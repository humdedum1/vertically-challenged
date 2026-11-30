#!/usr/bin/env python3
import ctypes
import hashlib
import http.server
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
from ctypes import wintypes


AMD64, ARM64 = 0x8664, 0xAA64
PROCESS_MACHINE_TYPE_INFO = 9
CURL = "/clangarm64/bin/curl.exe"
VERSION = "0.0.0-fixture"
PINS = {
    "impeccable": "ec7e681e6c08f3c910fd2d08c01bd304bb438f2503237a2a26a951fad5992c77",
    "impeccable.cmd": "cd56a6c239293390e6add0cee1b5b5674939962cf6dba90c193b83ab37d223c1",
}
SOURCE_PIN = "3da4ed3ee4ac0daa65fcd358eedd86ddf62627cde3453acb1a2b49e5e24ad327"

# $0 is the exact private launcher path. Running its bytes in this sh preserves
# the measured environment, process and the script's normal $0/argv.
SHELL = r"""
set -eu
PATH=/usr/bin:/bin:/run/current-system/sw/bin
export PATH
if command -v curl >/dev/null 2>&1; then
    echo 'Prerequisite failed: curl already resolves on restricted PATH' >&2
    exit 10
fi
hash_tool=$(command -v sha256sum || command -v shasum)
for tool in /mingw64/bin/curl.exe /ucrt64/bin/curl.exe /clangarm64/bin/curl.exe /mingw32/bin/curl.exe; do
    [ ! -f "$tool" ] || [ ! -x "$tool" ] || break
done
[ "$tool" = /clangarm64/bin/curl.exe ] && [ -x "$tool" ] || {
    echo "Prerequisite failed: expected CLANGARM64 bundled curl, resolved $tool" >&2
    exit 11
}
curl_win=$(/usr/bin/cygpath.exe -aw -- "$tool")
cache=$(/usr/bin/cygpath.exe -u -- "$2")
printf '%s\n' "${OS-}" "${PROCESSOR_ARCHITECTURE-}" "${PROCESSOR_ARCHITEW6432-}" \
    "$(/usr/bin/uname -s)" "$(/usr/bin/uname -m)" "${MSYSTEM-}" \
    "$tool" "$curl_win" "$cache" "$hash_tool" ready > "$1"
IFS= read -r IMPECCABLE_HOME
IFS= read -r port
[ "$IMPECCABLE_HOME" = "$cache" ]
case "$port" in ''|*[!0-9]*) exit 12 ;; esac
IMPECCABLE_DOWNLOAD_BASE="http://127.0.0.1:$port"
export IMPECCABLE_HOME IMPECCABLE_DOWNLOAD_BASE
IMPECCABLE_ALLOW_DOWNLOAD=1
export IMPECCABLE_ALLOW_DOWNLOAD
set -- probe
. "$0"
"""


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


def sha(payload):
    return hashlib.sha256(payload).hexdigest()


def machine(payload):
    offset = int.from_bytes(payload[60:64], "little")
    require(payload.startswith(b"MZ") and 64 <= offset <= len(payload) - 26
            and payload[offset:offset + 4] == b"PE\0\0"
            and payload[offset + 24:offset + 26] == b"\x0b\x02", "expected a PE32+ image")
    return int.from_bytes(payload[offset + 4:offset + 6], "little")


def pe(path, expected):
    payload = path.read_bytes()
    actual = machine(payload)
    print(f"PE {path} machine={actual:#06x} sha256={sha(payload)}", flush=True)
    require(actual == expected, f"Prerequisite failed: {path.name} PE expected {expected:#06x}")
    return payload


class ProcessMachineInformation(ctypes.Structure):
    _fields_ = [("machine", ctypes.c_uint16), ("reserved", ctypes.c_uint16), ("attributes", ctypes.c_uint32)]


def process(kernel, handle, expected, image=None):
    wow, host = wintypes.USHORT(), wintypes.USHORT()
    require(kernel.IsWow64Process2(handle, ctypes.byref(wow), ctypes.byref(host)),
            f"Prerequisite failed: IsWow64Process2 error {ctypes.get_last_error()}")
    info = ProcessMachineInformation()
    # IsWow64Process2 can report zero for AMD64 emulation. Use its host
    # result and ask Windows 11 for the process machine independently.
    require(kernel.GetProcessInformation(handle, PROCESS_MACHINE_TYPE_INFO, ctypes.byref(info), ctypes.sizeof(info)),
            f"Prerequisite failed: GetProcessInformation error {ctypes.get_last_error()}")
    if image is not None:
        path = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(path))
        require(kernel.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(size)),
                f"Prerequisite failed: QueryFullProcessImageNameW error {ctypes.get_last_error()}")
        require(Path(path.value).samefile(image), f"Prerequisite failed: process image {path.value} differs from {image}")
    print(f"Process {image or 'Python'} host={host.value:#06x} machine={info.machine:#06x} wow={wow.value:#06x}", flush=True)
    require(host.value == ARM64 and info.machine == expected,
            "Prerequisite failed: unexpected host or process architecture")


def selector(os_name, cpu, uname_s, uname_m):
    require(os_name == "Windows_NT" and cpu in ("AMD64", "ARM64")
            and re.fullmatch(r"(?:MSYS|MINGW64|CLANGARM64|CYGWIN)_NT-.+", uname_s)
            and uname_m == "x86_64",
            "Prerequisite failed: unexpected inherited Windows selector or emulated uname")
    return {"AMD64": "x64", "ARM64": "arm64"}[cpu]


def inventory(lines, curl, cache):
    os_name, cpu, arch_w6432, uname_s, uname_m, msystem, tool, curl_win, home, hash_tool, ready = lines
    print(f"Shell OS={os_name!r} PROCESSOR_ARCHITECTURE={cpu!r} PROCESSOR_ARCHITEW6432={arch_w6432!r} "
          f"uname={(uname_s, uname_m)!r} MSYSTEM={msystem!r} curl={tool!r} "
          f"hash={hash_tool!r} cache={home!r}", flush=True)
    arch = selector(os_name, cpu, uname_s, uname_m)
    require(arch_w6432 in ("", "ARM64"), "Prerequisite failed: unexpected PROCESSOR_ARCHITEW6432")
    require(ready == "ready" and tool == CURL and Path(curl_win).samefile(curl),
            "Prerequisite failed: restricted PATH did not select the measured CLANGARM64 curl")
    require(home == f"/{cache.drive[0].lower()}/{cache.as_posix()[3:]}" and " " in home and not cache.exists(),
            "Prerequisite failed: cygpath failed to identify the fresh spaced cache")
    return arch, home


def shell_report(child, path):
    deadline = time.monotonic() + 5
    while child.poll() is None and time.monotonic() < deadline:
        if path.is_file():
            raw = path.read_bytes()
            if raw.endswith(b"\n") and raw.splitlines()[-1] == b"ready":
                return raw.decode("ascii").splitlines()
        time.sleep(0.02)
    if child.poll() is None:
        raise RuntimeError("Prerequisite failed: sh inventory exceeded 5s watchdog")
    _, stderr = child.communicate(timeout=2)
    raise RuntimeError(f"Prerequisite failed: sh inventory exit={child.returncode}, stderr={stderr[:300]!r}")


def local_install(child, home, body, route):
    requests = []

    class Mirror(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def parse_request(self):
            if not super().parse_request():
                return False
            requests.append((self.client_address[0], self.command, self.path))
            return True

        def do_GET(self):
            if self.path != route or len(requests) != 1:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mirror) as server:
        listener = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        listener.start()
        try:
            stdout, stderr = child.communicate(input=f"{home}\n{server.server_port}\n".encode("ascii"), timeout=10)
        finally:
            server.shutdown()
            listener.join()
        require(requests == [("127.0.0.1", "GET", route)], f"expected one exact loopback GET, got {requests!r}")
    return child.returncode, stdout, stderr


def run(launchers, scratch, git):
    require(os.name == "nt" and ctypes.sizeof(ctypes.c_void_p) == 8, "Prerequisite failed: 64-bit Windows Python required")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    process(kernel, wintypes.HANDLE(kernel.GetCurrentProcess()), ARM64)
    sh = git / "usr/bin/sh.exe"
    curl = git / CURL.lstrip("/")
    for name in ("usr/bin/bash.exe", "usr/bin/sh.exe", "usr/bin/msys-2.0.dll"):
        pe(git / name, AMD64)
    pe(curl, ARM64)

    for name, digest in PINS.items():
        require(sha((launchers / name).read_bytes()) == digest, f"launcher input differs from reviewed bytes: {name}")
    exe = {arch: scratch / f"engine-{arch}.exe" for arch in ("x64", "arm64")}
    payload = {arch: pe(exe[arch], code) for arch, code in (("x64", AMD64), ("arm64", ARM64))}
    require(sha(payload["x64"]) != sha(payload["arm64"]), "fixture assets must be distinct")

    # Keep native Windows architecture fields untouched. Do not pass a
    # reconstructed environment block to CreateProcessW.
    for key in tuple(os.environ):
        if (key.startswith(("IMPECCABLE_", "MSYS2_", "BASH_FUNC_")) or key.endswith("_PROXY")
                or key in ("BASH_ENV", "ENV", "CDPATH", "SHELLOPTS", "BASHOPTS", "MSYS")):
            del os.environ[key]
    os.environ["NO_PROXY"] = "127.0.0.1"

    with tempfile.TemporaryDirectory(prefix="launcher scratch ", dir=scratch) as directory:
        root = Path(directory)
        cache, report, temp = root / "MSYS cache root", root / "shell inventory", root / "temp"
        temp.mkdir()
        os.environ.update(HOME=str(root), TMP=str(temp), TEMP=str(temp), TMPDIR=str(temp))
        launcher = root / "impeccable"
        launcher.write_bytes((launchers / "impeccable").read_bytes())
        require(sha(launcher.read_bytes()) == PINS["impeccable"], "private launcher bytes differ")
        (root / "VERSION").write_text(VERSION + "\n", encoding="ascii")
        names = {arch: f"impeccable-windows-{arch}.exe" for arch in exe}
        (root / "engine-checksums.txt").write_text("".join(
            f"{VERSION} {names[arch]} {sha(payload[arch])}\n" for arch in exe), encoding="ascii")

        with subprocess.Popen([str(sh), "-c", SHELL, launcher.as_posix(), report.as_posix(), cache.as_posix()],
                              cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as shell:
            try:
                process(kernel, wintypes.HANDLE(int(shell._handle)), AMD64, sh)
                arch, home = inventory(shell_report(shell, report), curl, cache)
                with subprocess.Popen([str(curl), "-q", "--config", "-", "--version"],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as candidate:
                    try:
                        process(kernel, wintypes.HANDLE(int(candidate._handle)), ARM64, curl)
                        version, errors = candidate.communicate(input=b"", timeout=5)
                        require(candidate.returncode == 0 and version.startswith(b"curl ") and not errors,
                                f"Prerequisite failed: bundled curl --version exit={candidate.returncode}, stderr={errors[:200]!r}")
                        print(version.splitlines()[0].decode("ascii"), flush=True)
                    finally:
                        if candidate.poll() is None:
                            candidate.kill()

                expected = f"{arch.upper()}:probe\r\n".encode("ascii")
                baseline = subprocess.run([str(exe[arch]), "probe"], cwd=root, stdin=subprocess.DEVNULL,
                                          capture_output=True, timeout=5)
                require((baseline.returncode, baseline.stdout, baseline.stderr) == (0, expected, b""),
                        f"Prerequisite failed: inert {arch} PE baseline {baseline!r}")
                print(f"PASS natural {arch} selection and inert baseline {expected!r}", flush=True)
                route = f"/engine-v{VERSION}/{names[arch]}"
                result = local_install(shell, home, payload[arch], route)
            finally:
                if shell.poll() is None:
                    shell.kill()

        slot = cache / "bin" / VERSION / names[arch]
        require(result == (0, expected, b""), f"launcher exit/stdout/stderr differed: {result!r}")
        require(slot.is_file() and slot.read_bytes() == payload[arch], "cache did not match the selected inert PE")
        require(set(cache.rglob("*")) == {slot, slot.parent, slot.parent.parent} and not list(temp.iterdir()),
                "unexpected cache or temp staging files")
        print(f"PASS one GET {route} from 127.0.0.1, matching cached PE sha256={sha(slot.read_bytes())}, "
              f"exit 0, matching stdout {expected!r}, empty stderr, clean staging", flush=True)


if __name__ == "__main__":
    import sys

    try:
        launchers, scratch, git = (Path(value).resolve(strict=True) for value in sys.argv[1:4])
        require(sha(Path(__file__).with_name("engine-fixture.c").read_bytes()) == SOURCE_PIN, "inert C source differs")
        run(launchers, scratch, git)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"FAIL {error}")
