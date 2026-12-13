import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

// Manual Windows check (PowerShell, from the repo root, with Node.js 22+):
//   Test-Path "$env:SystemRoot\System32\curl.exe"
//   npm ci
//   npx vitest run tests/impeccable-launcher.test.mjs --reporter=verbose
// Require True from Test-Path and passing "impeccable.cmd download diagnostics with curl"
// cases. Only the untrusted-certificate case may skip when OpenSSL is unavailable.
const windows = process.platform === 'win32';
const platform = windows ? 'windows' : process.platform;
const arch = !windows && process.arch === 'arm64' ? 'arm64' : 'x64';
const launcher = windows ? 'impeccable.cmd' : 'impeccable';
const asset = `impeccable-${platform}-${arch}${windows ? '.exe' : ''}`;
const releasePath = `/engine-v1.0.0/${asset}`;
const source = readFileSync(resolve('.agents/skills/impeccable/scripts', launcher), 'utf8');
const secrets = ['impeccable-test-user', 'impeccable-test-password', 'impeccable-test-token'];
const userinfo = `${secrets[0]}:${secrets[1]}`;

// The launcher resets PATH, so wget is only reachable on a machine that has
// curl by blanking the curl lookup in the temporary copy.
const curlLookup = 'curl_bin=$(command -v curl) || curl_bin=""';
// Look for a downloader where the temporary copy will look: the shell launcher
// resets PATH to /usr/bin:/bin; impeccable.cmd only checks %SystemRoot%\System32.
const onPath = (name) =>
  windows
    ? existsSync(join(process.env.SystemRoot ?? '', 'System32', `${name}.exe`))
    : ['/usr/bin', '/bin'].some((dir) => existsSync(join(dir, name)));
// impeccable.cmd downloads with curl.exe only, whatever else Windows has on PATH.
const tools = windows ? ['curl'] : ['curl', 'wget'];
const toolChecks = Object.fromEntries(tools.map((name) => [name, onPath(name)]));
const downloaders = Object.keys(toolChecks).filter((name) => toolChecks[name]);
for (const missing of Object.keys(toolChecks).filter((name) => !toolChecks[name])) {
  describe.skip(`${launcher} download diagnostics with ${missing} (skipped: ${missing} is not ${windows ? 'in System32' : 'on PATH'})`, () => {});
}
let openssl = false;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
  openssl = true;
} catch {}

const listen = (server) =>
  new Promise((done, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => done(server.address().port));
  });

// `edits` are [from, to] text replacements applied to the temporary copy.
async function run(downloader, base, edits = []) {
  const dir = mkdtempSync(join(tmpdir(), 'vc-impeccable-test-'));
  try {
    let script = source;
    if (downloader === 'wget') edits = [[curlLookup, 'curl_bin=""'], ...edits];
    for (const [from, to] of edits) {
      expect(script).toContain(from);
      script = script.replaceAll(from, to);
    }
    writeFileSync(join(dir, launcher), script);
    writeFileSync(join(dir, 'VERSION'), '1.0.0\n');
    writeFileSync(join(dir, 'engine-checksums.txt'), `1.0.0 ${asset} ${'0'.repeat(64)}\n`);
    const env = {
      HOME: dir,
      IMPECCABLE_HOME: join(dir, 'cache'),
      IMPECCABLE_ALLOW_DOWNLOAD: '1',
      IMPECCABLE_DOWNLOAD_BASE: base,
      NO_PROXY: '*',
      ...(windows && {
        SystemRoot: process.env.SystemRoot,
        PROCESSOR_ARCHITECTURE: 'AMD64',
        TEMP: dir,
      }),
    };
    const command = windows ? join(process.env.SystemRoot, 'System32', 'cmd.exe') : '/bin/sh';
    const args = windows ? ['/d', '/c', launcher, 'engine-probe'] : [launcher, 'engine-probe'];
    const result = await new Promise((done) => {
      execFile(command, args, { cwd: dir, env, timeout: 20000 }, (error, stdout, stderr) => {
        done({ code: error?.code, stdout, stderr });
      });
    });
    expect(result.code).toBe(127);
    for (const secret of secrets) expect(result.stdout + result.stderr).not.toContain(secret);
    return result.stderr.split(/\r?\n/, 1)[0].trimEnd();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const expectFailure = (diagnostic, context) => {
  const hint = windows
    ? ' and the release URL.'
    : ', the release URL, and curl or wget availability.';
  expect(diagnostic).toBe(
    `impeccable: could not download engine 1.0.0 (${asset}) (${context}); check network access${hint}`,
  );
};

// The launchers allow a download 90 seconds; the copies under test allow one.
const shortTimeouts = [['--max-time 90', '--max-time 1']];
if (!windows) shortTimeouts.push(['timeout --kill-after=5s 90s', 'timeout --kill-after=1s 1s']);

async function withServer(server, use) {
  const port = await listen(server);
  try {
    return await use(port);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

describe.skipIf(!['linux', 'darwin', 'windows'].includes(platform)).each(downloaders)(
  `${launcher} download diagnostics with %s`,
  (downloader) => {
    const curl = downloader === 'curl';

    // Serves `respond` and returns the diagnostic and the requested paths.
    async function http(respond, path = '/releases', edits = []) {
      const requests = [];
      const server = createServer((request, response) => {
        requests.push(request.url);
        respond(request, response);
      });
      const diagnostic = await withServer(server, (port) =>
        run(downloader, `http://${userinfo}@127.0.0.1:${port}${path}`, edits),
      );
      return { diagnostic, requests };
    }
    const status = (code) => (_, response) => response.writeHead(code).end();

    test.each([401, 404])('reports HTTP %i', async (code) => {
      const { diagnostic } = await http(status(code));
      // wget exits 6 when the server refuses the request as unauthorized.
      const wget = code === 401 ? 'wget exit 6, HTTP 401' : `wget exit 8, HTTP ${code}`;
      expectFailure(diagnostic, curl ? `curl exit 22, HTTP ${code}` : wget);
    });

    test('reports a server error status', async () => {
      const { diagnostic } = await http(status(503));
      expect(diagnostic).toBe(
        `impeccable: could not download engine 1.0.0 (${asset}): the release server returned HTTP 503. Try again later.`,
      );
    });

    test('reports the final status of a redirect without its URL', async () => {
      const { diagnostic } = await http((request, response) => {
        if (request.url.startsWith('/releases')) {
          response.writeHead(302, { Location: `/signed?token=${secrets[2]}` }).end();
        } else {
          response.writeHead(403, { 'X-Debug': secrets[2] }).end();
        }
      });
      expectFailure(diagnostic, curl ? 'curl exit 22, HTTP 403' : 'wget exit 8, HTTP 403');
    });

    test('refuses an empty HTTP 200 response', async () => {
      const { diagnostic } = await http(status(200));
      expect(diagnostic).toBe(
        `impeccable: downloaded file is empty (${asset}); refusing the unverified download`,
      );
    });

    test('requests a mirror base literally, without a doubled slash', async () => {
      const { requests } = await http(status(404), '/{a,b}[1-2]/');
      // wget percent-encodes the braces; decoding shows they were not expanded.
      expect(requests.map(decodeURI)).toEqual([`/{a,b}[1-2]${releasePath}`]);
    });

    test('names a DNS failure', async () => {
      const diagnostic = await run(downloader, `http://${userinfo}@mirror.invalid/releases`);
      expectFailure(diagnostic, `${downloader} exit ${curl ? 6 : 4}, DNS lookup failed`);
    }, 30000);

    test('names a refused connection', async () => {
      const server = createTcpServer();
      const port = await listen(server);
      await new Promise((done) => server.close(done));
      const diagnostic = await run(downloader, `http://${userinfo}@127.0.0.1:${port}/releases`);
      expectFailure(
        diagnostic,
        curl ? 'curl exit 7, connection failed' : 'wget exit 4, network failure',
      );
    }, 30000);

    test('names a timeout', async () => {
      // The server accepts the request and never answers. The copy shortens the
      // 90-second limits to one second so the test does not wait them out.
      const { diagnostic } = await http(() => {}, '/releases', shortTimeouts);
      expectFailure(diagnostic, curl ? 'curl exit 28, timed out' : 'wget exit 124, timed out');
    }, 30000);

    test('names a TLS handshake failure', async () => {
      const server = createTcpServer((socket) => {
        socket.on('error', () => {});
        socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
      });
      const diagnostic = await withServer(server, (port) =>
        run(downloader, `https://${userinfo}@127.0.0.1:${port}/releases`),
      );
      // Windows curl (Schannel) has not been run; the exit code may differ there.
      expectFailure(diagnostic, `${downloader} exit ${curl ? 35 : 4}, TLS handshake failed`);
    }, 30000);

    test.skipIf(!openssl)(
      'names an untrusted TLS certificate',
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'vc-impeccable-cert-'));
        try {
          const key = join(dir, 'key.pem');
          const cert = join(dir, 'cert.pem');
          execFileSync(
            'openssl',
            [
              'req',
              '-x509',
              '-newkey',
              'rsa:2048',
              '-nodes',
              '-days',
              '1',
              '-subj',
              '/CN=127.0.0.1',
            ].concat(['-keyout', key, '-out', cert]),
            { stdio: 'ignore' },
          );
          const server = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) });
          const diagnostic = await withServer(server, (port) =>
            run(downloader, `https://${userinfo}@127.0.0.1:${port}/releases`),
          );
          expectFailure(
            diagnostic,
            `${downloader} exit ${curl ? 60 : 5}, TLS certificate verification failed`,
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      30000,
    );
  },
);
