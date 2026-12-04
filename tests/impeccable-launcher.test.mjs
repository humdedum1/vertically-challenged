import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';

const windows = process.platform === 'win32';
const platform = windows ? 'windows' : process.platform;
const arch = !windows && process.arch === 'arm64' ? 'arm64' : 'x64';
const launcher = windows ? 'impeccable.cmd' : 'impeccable';
const asset = `impeccable-${platform}-${arch}${windows ? '.exe' : ''}`;
const releasePath = `/releases/engine-v1.0.0/${asset}`;
const dummyCredential = 'impeccable-test-password';

test.skipIf(!['linux', 'darwin', 'windows'].includes(platform)).each([404, 200])(
  `${launcher} keeps download credentials out of diagnostics for HTTP %i`,
  async (status) => {
    const dir = mkdtempSync(join(tmpdir(), 'vc-impeccable-test-'));
    const requests = [];
    const server = createServer((request, response) => {
      requests.push(request);
      response.writeHead(status).end();
    });
    try {
      copyFileSync(resolve('.agents/skills/impeccable/scripts', launcher), join(dir, launcher));
      writeFileSync(join(dir, 'VERSION'), '1.0.0\n');
      writeFileSync(join(dir, 'engine-checksums.txt'), `1.0.0 ${asset} ${'0'.repeat(64)}\n`);
      await new Promise((done, reject) => {
        server.once('error', reject).listen(0, '127.0.0.1', done);
      });
      const env = {
        HOME: dir,
        IMPECCABLE_HOME: join(dir, 'cache'),
        IMPECCABLE_ALLOW_DOWNLOAD: '1',
        IMPECCABLE_DOWNLOAD_BASE: `http://test-user:${dummyCredential}@127.0.0.1:${server.address().port}/releases`,
        NO_PROXY: '*',
      };
      const result = await new Promise((done) => {
        const command = windows ? join(process.env.SystemRoot, 'System32', 'cmd.exe') : '/bin/sh';
        const args = windows ? ['/d', '/c', launcher, 'engine-probe'] : [launcher, 'engine-probe'];
        const launcherEnv = windows
          ? {
              ...env,
              SystemRoot: process.env.SystemRoot,
              PROCESSOR_ARCHITECTURE: 'AMD64',
              TEMP: dir,
            }
          : env;
        execFile(
          command,
          args,
          { cwd: dir, env: launcherEnv, timeout: 5000 },
          (error, stdout, stderr) => {
            done({ code: error?.code, stdout, stderr });
          },
        );
      });

      expect(requests.map((request) => request.url)).toEqual([releasePath]);
      expect(result.code).toBe(127);
      const diagnostic = result.stderr.split(/\r?\n/, 1)[0].trimEnd();
      if (status === 404) {
        const hint = windows
          ? ' and the release URL.'
          : ', the release URL, and curl or wget availability.';
        const downloader = requests[0].headers['user-agent']?.startsWith('Wget/')
          ? 'wget exit 8'
          : 'curl exit 22, HTTP 404';
        expect(diagnostic).toBe(
          `impeccable: could not download engine 1.0.0 (${asset}) (${downloader}); check network access${hint}`,
        );
      } else {
        expect(diagnostic).toBe(
          `impeccable: downloaded file is empty (${asset}); refusing the unverified download`,
        );
      }
      expect(result.stdout + result.stderr).not.toContain(dummyCredential);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
