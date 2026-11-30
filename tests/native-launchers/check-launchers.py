#!/usr/bin/env python3
import argparse
import collections
import hashlib
import http.server
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import subprocess
import tempfile
import threading
import time


CURL_LIMITS = "--connect-timeout 10 --max-time 90 --retry 2 --retry-delay 1 --retry-max-time 30"
WGET_LIMITS = "timeout --kill-after=5s 90s wget --no-config --timeout=15 --tries=3"
VERSION = "0.0.0-fixture"


def check(label, condition, detail=None):
    print(f"{'PASS' if condition else 'FAIL'} {label}" + (f" ({detail})" if detail else ""), flush=True)
    return not bool(condition)


def file_at(path, data, executable=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if executable:
        path.chmod(0o755)


class Mirror(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        mode, _, asset = self.path.strip("/").split("/")
        self.server.requests[mode, asset] += 1
        if mode == "retry":
            self.send_error(503)
            return
        if mode == "late-503" and self.server.requests[mode, asset] == 1:
            time.sleep(31)
            self.send_error(503)
            return
        if mode == "early-close":
            return
        data = self.server.assets.get(asset)
        if data is None:
            self.send_error(404)
            return
        if mode == "bad":
            data = b"synthetic checksum mismatch\n"
        if mode == "empty":
            data = b""
        self.send_response(200)
        self.send_header("Content-Length", str(10_000 if mode == "trickle" else len(data)))
        self.end_headers()
        try:
            if mode == "trickle":
                for _ in range(1000):
                    self.wfile.write(b"x")
                    time.sleep(0.2)
            else:
                self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


def inert_script(label):
    return f'#!/bin/sh\nprintf "{label}:%s\\n" "$1"\n'.encode()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("launchers", type=Path)
    parser.add_argument("--mode", choices=["static", "posix", "wget", "mixed", "posthash", "cmd", "git-bash"], required=True)
    parser.add_argument("--shell", help="absolute path to native Git Bash sh.exe")
    parser.add_argument("--x64-exe", type=Path, help="native inert Windows test executable printing X64:<first arg>")
    parser.add_argument("--arm64-exe", type=Path, help="optional native ARM64 test executable printing ARM64:<first arg>")
    parser.add_argument("--timers", action="store_true", help="test shipped time limits with a steady loopback transfer")
    args = parser.parse_args()
    posix = (args.launchers / "impeccable").read_bytes()
    cmd = (args.launchers / "impeccable.cmd").read_bytes()
    if args.mode == "static":
        labels = re.findall(rb"^:([a-z0-9_]+)\r?$", cmd, re.M)
        references = re.findall(rb"\b(?:goto |call :)([a-z0-9_]+)", cmd)
        placement = cmd.split(b"\r\n:place\r\n", 1)[-1].split(b"\r\n:place_failed\r\n", 1)[0]
        return any([
            check("POSIX curl has connection, transfer and retry bounds", CURL_LIMITS.encode() in posix),
            check("CMD curl has the same bounds", CURL_LIMITS.encode() in cmd),
            check("Wget has idle, retry and wall-clock bounds", WGET_LIMITS.encode() in posix),
            check("CMD source retains CRLF", cmd.count(b"\n") == cmd.count(b"\r\n")),
            check("CMD labels are unique and references resolve", len(set(labels)) == len(labels) and set(references) <= set(labels)),
            check("CMD curl and certutil come from System32", b'SystemRoot%\\System32' in cmd and b'"%system_tools%\\curl.exe"' in cmd and b'"%system_tools%\\certutil.exe"' in cmd),
            check("CMD fallback targets the shared x64 cache slot", b'set "asset=impeccable-windows-x64.exe"\r\nset "cached=%cache_version%\\%asset%"' in cmd),
            check("CMD promoted path is hashed and matched before launch", re.search(rb'move /y .*?set "hash_target=%run%"\r\ncall :sha256.*?%actual%"=="%expected%" goto run', placement, re.S)),
        ])

    windows = args.mode in ("cmd", "git-bash")
    if windows and (os.name != "nt" or not args.x64_exe or (args.mode == "git-bash" and not args.shell)):
        parser.error("native Windows fixtures need Windows and --x64-exe; Git Bash also needs --shell")
    if args.mode in ("mixed", "posthash", "wget") and platform.system() != "Linux":
        parser.error("the tool-selection and architecture fixture modes require Linux")
    os_name = "windows" if windows else platform.system().lower()
    suffix = ".exe" if windows else ""
    cpu = os.environ.get("PROCESSOR_ARCHITECTURE", "") if windows else platform.machine()
    arch = "arm64" if cpu.lower() in ("arm64", "aarch64") else "x64"
    if args.mode == "mixed":
        arch = "x64"
    asset = f"impeccable-{os_name}-{arch}{suffix}"
    x64 = f"impeccable-{os_name}-x64{suffix}"
    arm64 = f"impeccable-{os_name}-arm64{suffix}"
    fixtures = {x64: args.x64_exe.read_bytes() if windows else inert_script("X64")}
    if not windows or args.arm64_exe:
        fixtures[arm64] = args.arm64_exe.read_bytes() if windows else inert_script("ARM64")

    with tempfile.TemporaryDirectory(prefix="launcher fixture ") as directory, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mirror) as server:
        root = Path(directory)
        launcher = root / "skill source" / "scripts" / ("impeccable.cmd" if args.mode == "cmd" else "impeccable")
        cache = root / "cache root"
        private_temp = root / "private temp"
        private_temp.mkdir()
        cache_version = cache / "bin" / VERSION
        legacy = cache_version / f"impeccable{suffix}"
        server.assets = dict(fixtures)
        server.requests = collections.Counter()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        source = cmd if args.mode == "cmd" else posix
        if args.mode in ("mixed", "posthash", "wget"):
            tools = root / "tools"
            tools.mkdir()
            for name in ("curl", "wget", "timeout", "uname", "sha256sum", "chmod", "find", "mkdir", "mv", "rm", "tr"):
                if args.mode != "wget" or name != "curl":
                    (tools / name).symlink_to(shutil.which(name))
            if args.mode == "mixed":
                (tools / "uname").unlink()
                file_at(tools / "uname", b'#!/bin/sh\nprintf "Linux %s\\n" "$FIXTURE_ARCH"\n', True)
            if args.mode == "posthash":
                # Simulate a failed verification of the final cache path. The file stays inert.
                (tools / "sha256sum").unlink()
                file_at(tools / "sha256sum", b'#!/bin/sh\nif read -r previous < "$FIXTURE_HASH_COUNT"; then\n  echo "00  -"\nelse\n  echo 1 > "$FIXTURE_HASH_COUNT"\n  exec /usr/bin/sha256sum\nfi\n', True)
            source = source.replace(b"PATH=/usr/bin:/bin:/run/current-system/sw/bin", f"PATH={shlex.quote(str(tools))}".encode())
        file_at(launcher, source, not windows)
        file_at(launcher.parent / "VERSION", (VERSION + "\n").encode())
        manifest = "".join(f"{VERSION} {name} {hashlib.sha256(data).hexdigest()}\n" for name, data in fixtures.items())
        file_at(launcher.parent / "engine-checksums.txt", manifest.encode())
        env = {key: value for key, value in os.environ.items() if not key.startswith("IMPECCABLE_") and not key.lower().endswith("_proxy")}
        env.update(IMPECCABLE_HOME=str(cache), TEMP=str(private_temp), TMP=str(private_temp), NO_PROXY="127.0.0.1", FIXTURE_HASH_COUNT=str(root / "hash-count"))
        if windows:
            env.update(OS="Windows_NT", IMPECCABLE_HOME=cache.as_posix())
        if args.mode == "cmd":
            command = [os.environ["ComSpec"], "/d", "/c", "call", str(launcher), "probe"]
        else:
            command = [args.shell or "/bin/sh", launcher.as_posix(), "probe"]

        def invoke(mode="ok", allow=True, fake_arch="x86_64", timeout=20, via=None, cache_home=None):
            local = dict(env, IMPECCABLE_DOWNLOAD_BASE=f"http://127.0.0.1:{server.server_port}/{mode}", FIXTURE_ARCH=fake_arch)
            if cache_home is not None:
                local["IMPECCABLE_HOME"] = cache_home
            if allow:
                local["IMPECCABLE_ALLOW_DOWNLOAD"] = "1"
            return subprocess.run(via or command, env=local, cwd=root, capture_output=True, text=True, timeout=timeout)

        def success(result, selected):
            label = selected.split("-")[-1].removesuffix(".exe").upper()
            return result.returncode == 0 and result.stdout.strip() == f"{label}:probe"

        def clean(cache_dir=cache):
            return not list(cache_dir.rglob(".impeccable.part.*")) and not list(private_temp.iterdir())

        if args.mode == "posthash":
            result = invoke()
            return check("failed hash of promoted path refuses execution and cleans staging", result.returncode == 127 and not result.stdout and clean(), result.stdout.strip() or result.stderr.strip())

        failures = []
        if args.mode == "mixed":
            for machine, name in (("x86_64", x64), ("aarch64", arm64)):
                failures.append(check(f"install synthetic {name}", success(invoke(fake_arch=machine), name)))
            for machine, name in (("x86_64", x64), ("aarch64", arm64)):
                failures.append(check(f"reuse synthetic {name} with downloads disabled", success(invoke(allow=False, fake_arch=machine), name)))
            failures.append(check("both pinned payloads coexist", all((cache_version / name).is_file() for name in (x64, arm64))))
            return any(failures)

        picked = asset if asset in fixtures else x64
        cached = cache_version / picked
        failures.append(check("explicit opt-in required before mirror access", invoke(allow=False).returncode == 127 and not server.requests))
        for mode, message in (("bad", "checksum mismatch"), ("empty", "downloaded file is empty")):
            result = invoke(mode)
            failures.append(check(f"{mode} payload refused and staging cleaned", result.returncode == 127 and message in result.stderr and not result.stdout and clean() and not cached.exists(), result.stderr.strip()))
        if args.mode == "wget":
            result = invoke("early-close")
            failures.append(check("Wget retries an early close at most three times and cleans staging", result.returncode == 127 and not result.stdout and server.requests["early-close", picked] == 3 and clean()))
        else:
            result = invoke("retry")
            failures.append(check("curl retries a 503 twice and cleans staging", result.returncode == 127 and server.requests["retry", picked] == 3 and clean(), server.requests["retry", picked]))
        if args.timers:
            if args.mode != "wget":
                result = invoke("late-503", timeout=45)
                count = server.requests["late-503", picked]
                failures.append(check("late 503 stops without another request and cleans staging", result.returncode == 127 and not result.stdout and count == 1 and clean() and not cached.exists(), f"{count} request(s), {result.stderr.strip()}"))
            started = time.monotonic()
            try:
                result = invoke("trickle", timeout=145)
            except subprocess.TimeoutExpired as exc:
                count = server.requests["trickle", picked]
                stderr = (exc.stderr or b"").decode("utf-8", errors="replace")
                diagnostics = "\n".join(line for line in stderr.splitlines() if line.startswith("impeccable:"))
                tail = ascii(diagnostics[-500:])[1:-1][-500:]
                server.shutdown()
                return check("launcher completes before the outer deadline", False, f"{time.monotonic() - started:.2f}s, {count} request(s), clean={clean()}, launcher stderr tail={tail or '<none>'}")
            elapsed = time.monotonic() - started
            count = server.requests["trickle", picked]
            detail = f"{elapsed:.2f}s, {count} request(s), clean={clean()}, {result.stderr.strip()}"
            timed_out = args.mode == "wget" or "curl exit 28" in result.stderr
            failures.append(check("steady partial transfer stops after one attempt and cleans staging", result.returncode == 127 and not result.stdout and 85 < elapsed < 105 and count == 1 and clean() and timed_out, detail))
        result = invoke()
        failures.append(check("install pinned engine in asset-specific cache", success(result, picked) and cached.is_file() and cached.read_bytes() == fixtures[picked] and clean(), result.stderr.strip()))
        if not windows:
            failures.append(check("new cached engine is executable", os.access(cached, os.X_OK)))
        request_count = sum(server.requests.values())
        failures.append(check("verified cache reuse makes no request", success(invoke(allow=False), picked) and sum(server.requests.values()) == request_count))
        if args.mode == "cmd" and args.shell:
            shell_launcher = launcher.with_name("impeccable")
            file_at(shell_launcher, posix)
            git_bash = [args.shell, shell_launcher.as_posix(), "probe"]
            result = invoke(allow=False, via=git_bash)
            failures.append(check("Git Bash reuses the CMD-verified cache without network", success(result, picked) and sum(server.requests.values()) == request_count and clean(), result.stderr.strip()))
            cached.unlink()
            result = invoke(via=git_bash)
            failures.append(check("Git Bash installs to the same slot", success(result, picked) and cached.read_bytes() == fixtures[picked] and sum(server.requests.values()) == request_count + 1 and clean(), result.stderr.strip()))
            request_count = sum(server.requests.values())
            failures.append(check("CMD reuses the Git Bash cache without network", success(invoke(allow=False), picked) and sum(server.requests.values()) == request_count))
        file_at(cached, b"benign stale cache entry\n")
        result = invoke(allow=False)
        failures.append(check("keyed cache hash mismatch blocks execution", result.returncode == 127 and not result.stdout and sum(server.requests.values()) == request_count and clean()))
        file_at(legacy, fixtures[picked])
        failures.append(check("legacy verified cache remains usable", success(invoke(allow=False), picked)))
        if not windows:
            failures.append(check("legacy cached engine executable bit restored", os.access(legacy, os.X_OK)))
        if windows and arch == "arm64" and not args.arm64_exe:
            failures.append(check("x64-only manifest uses only the x64 asset", not (cache_version / arm64).exists() and not any(name == arm64 for _, name in server.requests)))
        if windows and arch == "arm64" and args.arm64_exe:
            # Exercise fallback with a pinned native asset unavailable at the mirror.
            server.assets.pop(arm64)
            shutil.rmtree(cache_version)
            result = invoke()
            failures.append(check("ARM64 404 falls back into shared x64 slot", success(result, x64) and (cache_version / x64).is_file() and not (cache_version / arm64).exists()))
        if args.mode == "git-bash":
            msys_cache = root / "MSYS cache root"
            msys_slot = msys_cache / "bin" / VERSION / picked
            convert = (
                'PATH=/usr/bin:/bin:/run/current-system/sw/bin; '
                '! command -v curl >/dev/null && [ -f /mingw64/bin/curl.exe ] && [ -x /mingw64/bin/curl.exe ] && '
                'exec /usr/bin/cygpath.exe -u -- "$1"'
            )
            converted = subprocess.run([args.shell, "-c", convert, "cygpath", msys_cache.as_posix()],
                                       env=env, cwd=root, capture_output=True, text=True, timeout=5)
            msys_home = converted.stdout.rstrip("\r\n")
            drive = msys_cache.drive.lower().removesuffix(":")
            expected_home = f"/{drive}/{msys_cache.as_posix()[3:]}"
            if (converted.returncode != 0 or not re.fullmatch(r"/[a-z]/[^\r\n]+", msys_home)
                    or msys_home != expected_home or " " not in msys_home or msys_cache.exists()):
                return check("Git Bash has bundled MinGW curl and a fresh MSYS-form cache with spaces", False)
            before = server.requests.copy()
            result = invoke(timeout=10, cache_home=msys_home)
            new_requests = server.requests - before
            failures.append(check("Git Bash bundled curl installs into a fresh MSYS-form cache with spaces",
                                  new_requests == {("ok", picked): 1} and success(result, picked)
                                  and msys_slot.is_file() and msys_slot.read_bytes() == fixtures[picked]
                                  and clean(msys_cache),
                                  f"{sum(new_requests.values())} new request(s), {result.stderr.strip()}"))
        server.shutdown()
        return any(failures)


if __name__ == "__main__":
    raise SystemExit(int(main()))
