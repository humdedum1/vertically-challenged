import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { encode, MAX_BACKUP_BYTES } from '../src/backup/codec';
import { buildFullBackup } from '../src/backup/snapshot';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups, openRemoteBackup } from '../src/sidepanel/panels/settings/full-backup';

const { contains, request } = vi.hoisted(() => ({ contains: vi.fn(), request: vi.fn() }));
vi.mock('wxt/browser', () => ({ browser: { permissions: { contains, request } } }));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));
beforeEach(() => {
  request.mockReset().mockResolvedValue(true);
  contains.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const origin = 'https://archive.invalid';
const name = 'vc-backup-20260101-000000-desktop.vcb';
const cfg = parseConfig({
  target: 'webdav',
  webdav: { url: `${origin}/alias/`, user: 'u', password: 'p' },
});
const full = (css: string) =>
  buildFullBackup(
    { settings: DEFAULT_SETTINGS, themes: [], layouts: [], sessions: [], customCss: css },
    '1.3.0',
  );
const plain = await encode(full('.plain{}'));
const encrypted = await encode(full('.encrypted{}'), 'fixture');
const corrupted = encrypted.slice();
corrupted[corrupted.length - 1] = (corrupted.at(-1) ?? 0) ^ 1;
const invalidIterations = encrypted.slice();
new DataView(invalidIterations.buffer).setUint32(4, 1_200_001);
const response = (bytes: Uint8Array, init?: ResponseInit) => new Response(bytes as BodyInit, init);
const redirected = (res: Response, url: string) =>
  Object.defineProperties(res, { url: { value: url }, redirected: { value: true } });
const listing = () =>
  new Response(
    '<multistatus xmlns="DAV:"><response><href>/canonical/</href></response>' +
      `<response><href>/canonical/${name}</href></response></multistatus>`,
    { status: 207 },
  );

function fixture(
  canonical: () => Response,
  alias = () => response(plain),
  list = () => redirected(listing(), `${origin}/canonical/`),
) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(`${init?.method} ${path}`);
      if (init?.method === 'PROPFIND') return list();
      if (init?.method === 'GET' && path === `/canonical/${name}`) return canonical();
      if (init?.method === 'GET' && path === `/alias/${name}`) return alias();
      throw new Error('Unexpected fixture request');
    }),
  );
  return calls;
}

it.each([
  ['a 53-byte VCBE envelope', () => response(encrypted.slice(0, 53))],
  ['out-of-range VCBE iterations', () => response(invalidIterations)],
  ['an HTTP 206 file', () => response(plain, { status: 206 })],
  [
    'a 200 file with Content-Range',
    () => response(plain, { headers: { 'Content-Range': 'bytes 0-99/200' } }),
  ],
  [
    'an oversized response',
    () => response(plain, { headers: { 'Content-Length': String(MAX_BACKUP_BYTES + 1) } }),
  ],
  ['an HTML sign-in page', () => new Response('<html>Sign in</html>')],
  ['corrupt gzip', () => response(new Uint8Array([0x1f, 0x8b, 0, 1, 2]))],
  ['a plausible encrypted file', () => response(encrypted)],
  ['a plausible but damaged encrypted file', () => response(corrupted)],
  [
    'a same-origin URL with an encoded slash',
    () => redirected(response(plain), `${origin}/other%2fpath/${name}`),
  ],
  [
    'a same-origin URL with a different leaf',
    () => redirected(response(plain), `${origin}/different.vcb`),
  ],
  [
    'a blob URL with the configured origin but a different scheme',
    () => redirected(response(plain), `blob:${origin}/${name}`),
  ],
] as const)('gives the configured folder a chance after %s', async (_label, canonical) => {
  const calls = fixture(canonical);
  await expect(listRemoteBackups(cfg)).resolves.toEqual([name]);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({
    ok: true,
    value: { customCss: '.plain{}' },
  });
  expect(calls).toEqual(['PROPFIND /alias', `GET /canonical/${name}`, `GET /alias/${name}`]);
});

it('keeps the first valid backup and requests an identical path only once', async () => {
  const calls = fixture(
    () => response(plain),
    () => response(plain),
    () => redirected(listing(), `${origin}/alias/`),
  );
  // The listing resolves to the same path. Its hrefs still identify the unambiguous collection.
  await expect(listRemoteBackups(cfg)).resolves.toEqual([name]);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({ ok: true });
  expect(calls).toEqual(['PROPFIND /alias', `GET /alias/${name}`]);
});

it('restores through the WebDAV origin root when an alias listing includes an invalid UTF-8 sibling', async () => {
  const root = parseConfig({ ...cfg, webdav: { ...cfg.webdav, url: `${origin}/` } });
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method} ${path}`);
    if (init.method === 'PROPFIND' && path === '/') {
      const rows = ['/canonical', `/canonical/${name}`, '/canonical/ui-%FF.txt'];
      return new Response(
        `<multistatus xmlns="DAV:">${rows.map((href) => `<response><href>${href}</href></response>`).join('')}</multistatus>`,
        { status: 207 },
      );
    }
    if (init.method === 'GET' && path === `/${name}`) return response(plain);
    throw new Error('Unexpected fixture request');
  });
  await expect(listRemoteBackups(root)).resolves.toEqual([name]);
  await expect(openRemoteBackup(root, name, '')).resolves.toMatchObject({
    ok: true,
    value: { customCss: '.plain{}' },
  });
  expect(calls).toEqual(['PROPFIND /', `GET /${name}`]);
});

it('uses the redirected folder path and accepts a routed download on the same origin', async () => {
  const calls = fixture(
    () => redirected(response(plain), `${origin}/canonical/${name}?route=archive`),
    () => new Response(null, { status: 404 }),
    () => redirected(listing(), `${origin}/canonical?route=archive`),
  );
  await expect(listRemoteBackups(cfg)).resolves.toEqual([name]);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({ ok: true });
  expect(calls).toEqual(['PROPFIND /alias', `GET /canonical/${name}`]);
});

it('prompts after trying both folders, and falls back after authentication or validation fails', async () => {
  const calls = fixture(
    () => response(corrupted),
    () => response(encrypted),
  );
  await listRemoteBackups(cfg);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({
    ok: false,
    needsPassphrase: true,
  });
  await expect(openRemoteBackup(cfg, name, 'wrong')).resolves.toMatchObject({
    ok: false,
    error: /Wrong passphrase/,
  });
  await expect(openRemoteBackup(cfg, name, 'fixture')).resolves.toMatchObject({
    ok: true,
    value: { customCss: '.encrypted{}' },
  });
  expect(calls.slice(1)).toEqual(
    Array.from({ length: 3 }, () => [`GET /canonical/${name}`, `GET /alias/${name}`]).flat(),
  );
});

it('keeps the plausible result when the other body is invalid, and rejects plain input with a password', async () => {
  fixture(
    () => response(encrypted),
    () => new Response('<html/>'),
  );
  await listRemoteBackups(cfg);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({
    ok: false,
    needsPassphrase: true,
  });
  fixture(
    () => response(corrupted),
    () => response(plain),
  );
  await listRemoteBackups(cfg);
  await expect(openRemoteBackup(cfg, name, 'fixture')).resolves.toMatchObject({ ok: false });
});

it('keeps the canonical validation error when the alias is missing', async () => {
  const calls = fixture(
    () => new Response('<html>Sign in</html>'),
    () => new Response(null, { status: 404 }),
  );
  await listRemoteBackups(cfg);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({
    ok: false,
    error: 'Not a Vertically Challenged backup file',
  });
  expect(calls.slice(1)).toEqual([`GET /canonical/${name}`, `GET /alias/${name}`]);
});

it('rejects a foreign listing or leaf before opening its response stream', async () => {
  const outside = (res: Response, path: string) => {
    const foreign = redirected(res, `https://archive.invalid:8443${path}`);
    const body = vi.spyOn(foreign.body as ReadableStream, 'getReader');
    return { foreign, body };
  };
  const list = outside(listing(), '/canonical/');
  fixture(
    () => response(plain),
    () => response(plain),
    () => list.foreign,
  );
  await expect(listRemoteBackups(cfg)).rejects.toThrow(/WebDAV listing/);
  expect(list.body).not.toHaveBeenCalled();

  const leaf = outside(response(plain), `/canonical/${name}`);
  const calls = fixture(() => leaf.foreign);
  await listRemoteBackups(cfg);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({ ok: true });
  expect(leaf.body).not.toHaveBeenCalled();
  expect(calls).toEqual(['PROPFIND /alias', `GET /canonical/${name}`, `GET /alias/${name}`]);
});

it('cancels a body stalled after its headers and gives the alias a fresh deadline', async () => {
  const requestClock = new AbortController();
  const aliasClock = new AbortController();
  const cancel = vi.fn();
  const started = Promise.withResolvers<void>();
  const canonical = () =>
    new Response(
      new ReadableStream({ pull: () => started.resolve(), cancel }, { highWaterMark: 0 }),
    );
  const calls = fixture(canonical);
  await listRemoteBackups(cfg);
  const timeout = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(requestClock.signal)
    .mockReturnValueOnce(aliasClock.signal);
  const opened = openRemoteBackup(cfg, name, '');
  await started.promise;
  const requestedDeadline = timeout.mock.calls[0]?.[0];
  requestClock.abort(new DOMException('Request timed out', 'TimeoutError'));
  // A broken implementation leaves the body pending; bound the test as well.
  await expect(
    Promise.race([opened, new Promise((r) => setTimeout(r, 250))]),
  ).resolves.toMatchObject({ ok: true });
  expect(cancel).toHaveBeenCalledOnce();
  expect(requestedDeadline).toBe(30_000);
  expect(timeout.mock.calls[1]?.[0]).toBe(30_000);
  expect(calls).toEqual(['PROPFIND /alias', `GET /canonical/${name}`, `GET /alias/${name}`]);
});

it('cancels a body that crosses the byte cap without a Content-Length and tries the alias', async () => {
  const cancel = vi.fn();
  const calls = fixture(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_BACKUP_BYTES));
            controller.enqueue(new Uint8Array([0]));
          },
          cancel,
        }),
      ),
  );
  await listRemoteBackups(cfg);
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({ ok: true });
  expect(cancel).toHaveBeenCalledOnce();
  expect(calls.slice(1)).toEqual([`GET /canonical/${name}`, `GET /alias/${name}`]);
});

it.each(['permissions', 'configuration'])(
  'withholds the listing when %s changes mid-read',
  async (change) => {
    let current = true;
    fixture(
      () => response(plain),
      () => response(plain),
      () => {
        if (change === 'permissions') contains.mockResolvedValue(false);
        else current = false;
        return redirected(listing(), `${origin}/canonical/`);
      },
    );
    const warn = vi.fn();
    await expect(listRemoteBackups(cfg, () => current, warn)).rejects.toThrow(
      /revoked|settings changed/,
    );
    expect(warn).not.toHaveBeenCalled();
  },
);

it.each(['permissions', 'configuration'])(
  'withholds results when %s changes mid-read',
  async (change) => {
    let current = true;
    fixture(() => {
      if (change === 'permissions') contains.mockResolvedValue(false);
      else current = false;
      return response(plain);
    });
    await listRemoteBackups(cfg);
    await expect(openRemoteBackup(cfg, name, '', () => current)).rejects.toThrow(
      /Permission|settings changed/i,
    );
  },
);
