#!/usr/bin/env python3
import argparse
import difflib
import hashlib
import http.server
import os
from pathlib import Path
import platform
import re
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

# Same restricted PATH and bundled candidate order as the exact POSIX launcher.
DISCOVER = r'''PATH=/usr/bin:/bin:/run/current-system/sw/bin
if command -v curl; then exit 10; fi
for tool in /mingw64/bin/curl.exe /ucrt64/bin/curl.exe /clangarm64/bin/curl.exe /mingw32/bin/curl.exe; do
    if [ -f "$tool" ] && [ -x "$tool" ]; then printf '%s\n' "$tool"; exit 0; fi
done
exit 11
'''
HEAD = r'''PATH=/usr/bin:/bin:/run/current-system/sw/bin
exec "$1" -q -fsIL --proto '=https' --proto-redir '=https' --max-redirs 4 \
  --connect-timeout 10 --max-time 20 --retry 0 -o NUL \
  -w 'status=%{http_code} tls=%{ssl_verify_result} redirects=%{num_redirects} bytes=%{size_download}\n' -- "$2"
'''


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def preview(text):
    return ascii(text[:240])[:240]


def fixture_inputs(launchers):
    sources = {name: (launchers / name).read_bytes() for name in PINS}
    for name, source in sources.items():
        require(sha(source) == PINS[name], f"launcher bytes differ from reviewed input: {name}")
    posix = sources["impeccable"].decode()
    version = (launchers / "VERSION").read_text().strip()
    require(version == "0.1.32", "unexpected pinned engine VERSION")
    pin = f"{version} {ASSET} 97f56fc57d14fee25af6f0656703a0471292ce2319a482c680c71afec06ce0cb"
    require(pin in (launchers / "engine-checksums.txt").read_text().splitlines(), "missing pinned x64 asset digest")
    base = re.search(r'\$\{IMPECCABLE_DOWNLOAD_BASE:-(https://[^}]+)\}', posix)
    require(base and base[1] == "https://github.com/pbakaus/impeccable/releases/download", "unexpected release base")
    return sources["impeccable.cmd"], f"{base[1]}/engine-v{version}/{ASSET}"


def inject_mismatch(cmd):
    placement = cmd.split(b"\r\n:place\r\n")[1].split(b"\r\n:place_failed\r\n")[0]
    require(cmd.count(MOVE_OK) == placement.count(MOVE_OK) == 1, "expected one successful promotion anchor")
    return cmd.replace(MOVE_OK, MOVE_OK + b'>>"%cached%" echo ' + MISMATCH + b"\r\n", 1)


def bounded(command, timeout, env, *, cwd=None):
    try:
        return subprocess.run(command, env=env, cwd=cwd, capture_output=True, text=True, errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"{Path(command[0]).name} exceeded {timeout}s watchdog") from exc


def https_head(sh, url, env):
    result = bounded([sh, "-c", DISCOVER], 5, env)
    tool = result.stdout.strip()
    require(result.returncode == 0 and re.fullmatch(r"/(mingw64|ucrt64|clangarm64|mingw32)/bin/curl\.exe", tool),
            f"bundled curl discovery failed (exit={result.returncode}, path={preview(tool)}). Exit 10 means PATH already has curl, 11 means no bundled candidate")
    version = bounded([sh, "-c", 'exec "$1" -q --version', "curl-version", tool], 5, env)
    require(version.returncode == 0 and version.stdout.startswith("curl "), f"bundled tool version failed (exit={version.returncode})")
    print(f"PASS restricted PATH has no curl, selected {tool}, {preview(version.stdout.splitlines()[0])}", flush=True)
    result = bounded([sh, "-c", HEAD, "asset-head", tool, url], 25, env)
    stats = result.stdout.strip()
    accepted = re.fullmatch(r"status=2\d\d tls=0 redirects=[0-4] bytes=0", stats)
    require(result.returncode == 0 and accepted,
            f"HTTPS HEAD failed (curl exit={result.returncode}, {preview(stats)}). Check DNS/egress (6/7), final HTTP status (22), timeout (28), TLS handshake or trust (35/60), or redirect policy/limit (1/47)")
    print(f"PASS bounded HTTPS HEAD with default TLS trust, {stats}", flush=True)


def cmd_refusal(cmd, exe, env):
    system32 = Path(env["SystemRoot"]) / "System32"
    for tool in ("cmd.exe", "curl.exe", "certutil.exe"):
        require((system32 / tool).is_file(), f"missing native System32 {tool}")
    payload = exe.read_bytes()
    offset = int.from_bytes(payload[60:64], "little")
    require(payload.startswith(b"MZ") and offset >= 64 and payload[offset:offset + 6] == b"PE\0\0\x64\x86", "fixture is not an AMD64 PE")
    baseline = bounded([str(exe), "probe"], 5, env)
    require((baseline.returncode, baseline.stdout.strip()) == (0, "X64:probe"), "inert PE sanity check failed")

    request_path = f"/engine-v{VERSION}/{ASSET}"
    seen = []

    class Mirror(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            seen.append((self.client_address[0], self.command, self.path))
            if self.path != request_path:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with tempfile.TemporaryDirectory(prefix="vc50 CMD fixture ") as directory, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mirror) as server:
        root = Path(directory)
        launcher = root / "fixture copy.cmd"
        temp = root / "private temp"
        temp.mkdir()
        cache = root / "cache root"
        slot = cache / "bin" / VERSION / ASSET
        launcher.write_bytes(inject_mismatch(cmd))
        (root / "VERSION").write_bytes((VERSION + "\r\n").encode())
        (root / "engine-checksums.txt").write_bytes(f"{VERSION} {ASSET} {sha(payload)}\r\n".encode())
        local = dict(env, IMPECCABLE_HOME=str(cache), TEMP=str(temp), TMP=str(temp), NO_PROXY="127.0.0.1",
                     IMPECCABLE_DOWNLOAD_BASE=f"http://127.0.0.1:{server.server_port}", IMPECCABLE_ALLOW_DOWNLOAD="1")
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            result = bounded([str(system32 / "cmd.exe"), "/d", "/c", "call", str(launcher), "probe"], 30, local, cwd=root)
        finally:
            server.shutdown()
            worker.join()

        require(seen == [("127.0.0.1", "GET", request_path)], f"expected one matching loopback GET, received {len(seen)} request(s)")
        require(slot.is_file() and slot.read_bytes() == payload + MISMATCH + b"\r\n", "expected exactly the promoted inert PE plus benign test marker")
        require(result.returncode == 127 and not result.stdout and result.stderr.strip() == REFUSAL.format(slot),
                f"expected exit 127, no engine output and cached-download refusal (exit={result.returncode}, stdout={preview(result.stdout)}, stderr={preview(result.stderr)})")
        require(list(slot.parent.iterdir()) == [slot] and not list(temp.iterdir()), "CMD left staging files")
        print(f"PASS System32 CMD post-move refusal, one loopback GET, exit 127, exact refusal, no execution output, clean staging; pinned SHA-256 {sha(payload)}", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("launchers", type=Path)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--audit", action="store_true", help="print the test-only CMD diff and pinned URL offline")
    modes.add_argument("--https-sh", type=Path, metavar="GIT_SH", help="explicitly request one bounded HTTPS HEAD using native Git for Windows")
    modes.add_argument("--cmd-pe", type=Path, metavar="INERT_X64_PE", help="exercise the private CMD copy with the fixture PE and loopback")
    args = parser.parse_args()
    try:
        cmd, url = fixture_inputs(args.launchers)
        if args.audit:
            changed = inject_mismatch(cmd)
            print("".join(difflib.unified_diff(cmd.decode().splitlines(True), changed.decode().splitlines(True),
                                            fromfile="production/impeccable.cmd", tofile="scratch/fixture copy.cmd")), end="")
            print(f"Pinned HEAD URL {url}")
            return 0
        require(os.name == "nt" and platform.machine().upper() == os.environ.get("PROCESSOR_ARCHITECTURE") == "AMD64",
                "native Windows AMD64 Python is required")
        overrides = {"CURL_CA_BUNDLE", "SSL_CERT_FILE", "SSL_CERT_DIR", "SSLKEYLOGFILE"}
        env = {key: value for key, value in os.environ.items()
               if not key.upper().startswith("IMPECCABLE_") and not key.lower().endswith("_proxy") and key.upper() not in overrides}
        if args.https_sh:
            https_head(str(args.https_sh.resolve(strict=True)), url, env)
        else:
            cmd_refusal(cmd, args.cmd_pe.resolve(strict=True), env)
        return 0
    except (RuntimeError, OSError) as exc:
        print(f"FAIL {exc}", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
