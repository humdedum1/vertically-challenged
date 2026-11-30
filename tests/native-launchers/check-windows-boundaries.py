#!/usr/bin/env python3
import argparse
import difflib
import hashlib
import http.server
import os
from pathlib import Path
import platform
import re
import struct
import subprocess
import tempfile
import threading


PINS = {
    "impeccable": "ec7e681e6c08f3c910fd2d08c01bd304bb438f2503237a2a26a951fad5992c77",
    "impeccable.cmd": "cd56a6c239293390e6add0cee1b5b5674939962cf6dba90c193b83ab37d223c1",
}
ASSET = "impeccable-windows-x64.exe"
VERSION = "0.0.0-fixture"
MISMATCH = b"VC50_INERT_POST_MOVE_MISMATCH"
MOVE_OK = b'move /y "%part%" "%cached%" >nul 2>nul\r\nif errorlevel 1 goto place_failed\r\n'
REFUSAL = 'impeccable: cannot verify the cached download at "{}"; refusing to run it'
CMD_ARGS = r' /d /e:on /v:off /s /c "".\fixture copy.cmd" probe"'


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fixture_input(launchers):
    sources = {name: (launchers / name).read_bytes() for name in PINS}
    for name, source in sources.items():
        require(sha(source) == PINS[name], f"launcher bytes differ from reviewed input: {name}")
    return sources["impeccable.cmd"]


def inject_mismatch(cmd):
    marker_line = b'>>"%cached%" echo ' + MISMATCH + b"\r\n"
    placement = cmd.split(b"\r\n:place\r\n")[1].split(b"\r\n:place_failed\r\n")[0]
    require(cmd.count(MOVE_OK) == placement.count(MOVE_OK) == 1 and marker_line not in cmd,
            "expected one successful promotion anchor and no marker in production")
    return cmd.replace(MOVE_OK, MOVE_OK + marker_line, 1)


def native_tools(env):
    # Windows os.environ exposes uppercase keys. A copied dict is case-sensitive.
    value = env.get("SYSTEMROOT", "").strip()
    require(value, "Prerequisite failed: SystemRoot is missing")
    root = Path(value)
    require(root.is_absolute() and re.fullmatch(r"[A-Za-z0-9_ ./\\:\-]+", value) and root.is_dir(),
            "Prerequisite failed: SystemRoot is invalid")
    system32 = root / "System32"
    for tool in ("cmd.exe", "curl.exe", "certutil.exe"):
        require((system32 / tool).is_file(), f"Prerequisite failed: missing native System32 {tool}")
    return root, system32


def bounded(command, timeout, env, *, cwd=None, executable=None):
    try:
        return subprocess.run(command, executable=executable, env=env, cwd=cwd,
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"{Path(executable or command[0]).name} exceeded {timeout}s watchdog") from exc


def cmd_refusal(cmd, exe, env):
    windows, system32 = native_tools(env)
    require(re.fullmatch(r"[A-Za-z0-9_ ./\\:\-]+", str(exe)),
            "Prerequisite failed: PE scratch path must be ASCII and safe for CMD expansion")
    payload = exe.read_bytes()
    offset = int.from_bytes(payload[60:64], "little")
    require(payload.startswith(b"MZ") and offset >= 64 and payload[offset:offset + 6] == b"PE\0\0\x64\x86"
            and payload[offset + 24:offset + 26] == b"\x0b\x02", "fixture is not an AMD64 PE32+")

    request_path = f"/engine-v{VERSION}/{ASSET}"
    seen = []

    class Mirror(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def parse_request(self):
            if not super().parse_request():
                return False
            seen.append((self.client_address[0], self.command, self.path))
            return True

        def do_GET(self):
            if self.path != request_path:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with tempfile.TemporaryDirectory(prefix="vc50 CMD fixture ", dir=exe.parent) as directory:
        root = Path(directory)
        temp = root / "private temp"
        temp.mkdir()
        cmd_exe = system32 / "cmd.exe"
        # Set only the native process prerequisites and private inputs. Inherited
        # proxy, Impeccable and CMD pseudo-variable overrides cannot reach the child.
        child = dict(SYSTEMROOT=str(windows), WINDIR=str(windows), PROCESSOR_ARCHITECTURE="AMD64",
                     COMSPEC=str(cmd_exe), PATH=str(system32), TEMP=str(temp), TMP=str(temp))
        baseline = bounded([str(exe), "probe"], 5, child, cwd=root)
        require((baseline.returncode, baseline.stdout, baseline.stderr) == (0, b"X64:probe\r\n", b""),
                f"inert PE sanity check failed (exit={baseline.returncode}, stdout={baseline.stdout[:120]!r}, stderr={baseline.stderr[:120]!r})")
        print(f"PASS AMD64 PE32+ and harmless X64:probe, System32 CMD/curl/certutil present, PE SHA-256 {sha(payload)}", flush=True)

        launcher = root / "fixture copy.cmd"
        cache = root / "cache root"
        slot = cache / "bin" / VERSION / ASSET
        launcher.write_bytes(inject_mismatch(cmd))
        (root / "VERSION").write_bytes(f"{VERSION}\r\n".encode("ascii"))
        (root / "engine-checksums.txt").write_bytes(f"{VERSION} {ASSET} {sha(payload)}\r\n".encode("ascii"))

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mirror) as server:
            child.update(IMPECCABLE_HOME=str(cache), NO_PROXY="127.0.0.1", IMPECCABLE_ALLOW_DOWNLOAD="1",
                         IMPECCABLE_DOWNLOAD_BASE=f"http://127.0.0.1:{server.server_port}")
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                # /s strips the outside quotes. The fixed relative batch path
                # keeps the space-bearing cwd out of the command text.
                command = subprocess.list2cmdline([str(cmd_exe)]) + CMD_ARGS
                result = bounded(command, 30, child, cwd=root, executable=cmd_exe)
            finally:
                server.shutdown()
                worker.join()

        require(seen == [("127.0.0.1", "GET", request_path)], f"expected one matching loopback GET, received {seen!r}")
        require(slot.is_file() and slot.read_bytes() == payload + MISMATCH + b"\r\n",
                "expected exactly the promoted inert PE plus benign test marker")
        # CMD preserves the space before the production line's 1>&2 redirection.
        expected_stderr = (REFUSAL.format(slot) + " \r\n").encode("ascii")
        require((result.returncode, result.stdout, result.stderr) == (127, b"", expected_stderr),
                f"expected exit 127, no engine output and cached-download refusal (exit={result.returncode}, stdout={result.stdout[:240]!r}, stderr={result.stderr[:240]!r})")
        require(list(slot.parent.iterdir()) == [slot] and not list(temp.iterdir()), "CMD left staging files")
        print(f"PASS one GET {request_path} from 127.0.0.1, promoted PE plus marker, exit 127, empty stdout, exact stderr, clean staging", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("launchers", type=Path)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--audit", action="store_true", help="show the test-only CMD diff offline")
    modes.add_argument("--cmd-pe", type=Path, metavar="INERT_X64_PE", help="exercise the private CMD copy with the fixture PE and loopback")
    args = parser.parse_args()
    try:
        cmd = fixture_input(args.launchers)
        if args.audit:
            changed = inject_mismatch(cmd)
            print("".join(difflib.unified_diff(cmd.decode().splitlines(True), changed.decode().splitlines(True),
                                            fromfile="production/impeccable.cmd", tofile="scratch/fixture copy.cmd")), end="")
            print("PASS pinned launcher digests and one CRLF marker after successful promotion in the private copy")
            return 0
        require(os.name == "nt" and struct.calcsize("P") == 8
                and platform.machine().upper() == os.environ.get("PROCESSOR_ARCHITECTURE") == "AMD64",
                "Prerequisite failed: native Windows AMD64 Python is required")
        cmd_refusal(cmd, args.cmd_pe.resolve(strict=True), os.environ)
        return 0
    except (RuntimeError, OSError) as exc:
        print(f"FAIL {exc}", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
