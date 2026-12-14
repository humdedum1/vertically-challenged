// PR #47 review round 8 (item 73): legacy statuses after upgrade, WebDAV listings dev could read,
// and a folder address whose fragment or query would let a PUT replace another file.
import { expect, it, vi } from 'vitest';
import {
  backupHealth,
  CONFIG_KEY,
  parseConfig,
  parseStatus,
  runBackup,
  STATUS_KEY,
} from '../src/background/backup/scheduler';
import { encode } from '../src/backup/codec';
import { backupName } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { oxicloudTarget, oxicloudUrl, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';

const date = (day: number) => new Date(Date.UTC(2026, 0, day));
const device = 'desktop-ab12345678';
const name = backupName(date(1), device);
const path = '/backups';
const dav = { url: `https://fixture.invalid${path}`, user: 'u', password: 'fixture' };
const raw = { interval: 'daily', target: 'webdav', webdav: dav, keep: 1 };
const payload = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const row = (href: string, type: string, props = '') =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${type}</d:resourcetype>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const folderRow = row(`${path}/`, '<d:collection/>');
const listing = (contents: string, extra = '') =>
  new Response(`<d:multistatus xmlns:d="DAV:" ${extra}>${contents}</d:multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
  });

function server(fail?: 'list' | 'delete') {
  const files = new Map<string, Uint8Array>();
  const methods: string[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    methods.push(method);
    const at = new URL(String(input)).pathname;
    if (method === 'PUT') {
      files.set(at, new Uint8Array(init?.body as Uint8Array));
      return new Response(null, { status: 201 });
    }
    if (method === 'GET') {
      const bytes = files.get(at);
      return bytes ? new Response(bytes as BodyInit) : new Response(null, { status: 404 });
    }
    if (method === 'DELETE') return new Response(null, { status: fail === 'delete' ? 403 : 204 });
    if (method === 'PROPFIND') {
      if (fail === 'list') return new Response(null, { status: 503 });
      return listing(folderRow + [...files.keys()].map((key) => row(key, '')).join(''));
    }
    throw new Error('unexpected mock request');
  };
  return { files, methods, fetcher };
}

function store(initial: Record<string, unknown>) {
  const data = { ...initial };
  return {
    data,
    api: {
      get: async (key: string) => ({ [key]: structuredClone(data[key]) }),
      set: async (items: Record<string, unknown>) =>
        void Object.assign(data, structuredClone(items)),
    },
  };
}

it.each([
  [
    'href-only responses',
    () =>
      listing(
        `<d:response><d:href>${path}/</d:href></d:response><d:response><d:href>${path}/${name}</d:href></d:response>`,
      ),
  ],
  [
    'a valid non-ASCII namespace prefix',
    () => listing(folderRow + row(`${path}/${name}`, ''), 'xmlns:é="urn:fixture:extension"'),
  ],
])('restore lists a WebDAV backup from %s', async (_case, response) => {
  const target = webdavTarget(dav, async () => response());
  await expect(target.list?.()).resolves.toEqual([name]);
});

it('href-only listings keep the same-origin and direct-child checks', async () => {
  const href = (h: string) => `<d:response><d:href>${h}</d:href></d:response>`;
  const target = webdavTarget(dav, async () =>
    listing(
      href(`${path}/`) +
        href(`https://other.invalid${path}/${name}`) +
        href(`${path}/sub/${name}`) +
        href(`${path}/${name}`),
    ),
  );
  await expect(target.list?.()).resolves.toEqual([name]);
  // A response-level status is not an href-only entry.
  const denied = webdavTarget(dav, async () =>
    listing(
      `<d:response><d:href>${path}/${name}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`,
    ),
  );
  await expect(denied.list?.()).rejects.toThrow('WebDAV listing could not be read');
});

it('an interrupted cleanup from an earlier build makes the next unchanged run upload again', async () => {
  const backing = store({ [CONFIG_KEY]: raw });
  const { files, fetcher, methods } = server();
  const deps = {
    storage: backing.api,
    target: () => webdavTarget(dav, fetcher),
    version: '1.3.0',
    device: async () => device,
    now: () => date(2),
    collect: async () => payload('current'),
  };
  const first = await runBackup(deps);
  // The earlier build wrote this before cleanup; the verified copy then went missing.
  backing.data[STATUS_KEY] = { ...first, cleanup: 'pending' };
  files.clear();
  const next = await runBackup(deps);
  expect(next.skipped).toBeUndefined();
  expect(next.error).toBeUndefined();
  expect(files.size).toBe(1);
  expect(backing.data[STATUS_KEY]).not.toHaveProperty('cleanup');
  // Then it behaves normally: unchanged content is skipped.
  expect((await runBackup(deps)).skipped).toBe(true);
  expect(methods).toEqual(['PUT', 'GET', 'PUT', 'GET']);
});

it.each([
  ['WebDAV listing failed (HTTP 503)'],
  ['WebDAV delete failed (HTTP 403)'],
  ['S3 listing failed (HTTP 500)'],
  ['S3 delete failed (HTTP 403)'],
  ['Dropbox request failed (HTTP 409)'],
])(
  'a dev cleanup error "%s" is no failure after upgrade, and the next run uploads',
  async (error) => {
    // What dev wrote when pruning failed after a verified upload: the previous success plus the error.
    const at = date(1).getTime();
    const devStatus = {
      at,
      checkedAt: at,
      name,
      hash: 'h',
      to: 'webdav:x',
      error,
      skipped: false,
    };
    const status = parseStatus(devStatus);
    expect(status.error).toBeUndefined();
    expect(backupHealth(parseConfig(raw), status, date(2).getTime())).toBe('ok');
    const backing = store({ [CONFIG_KEY]: raw, [STATUS_KEY]: devStatus });
    const { files, fetcher } = server('list');
    const next = await runBackup({
      storage: backing.api,
      target: () => webdavTarget(dav, fetcher),
      version: '1.3.0',
      device: async () => device,
      now: () => date(2),
      collect: async () => payload('current'),
    });
    expect(next).toMatchObject({ name: expect.any(String) });
    expect(next.error).toBeUndefined();
    expect(next.skipped).toBeUndefined();
    expect(files.size).toBe(1);
  },
);

it.each([
  ['WebDAV upload failed (HTTP 507)', undefined],
  ['WebDAV download failed (HTTP 500)', undefined],
  ['The uploaded backup did not match what was sent; check the server', undefined],
  // This build's own status: only unversioned dev records carry dev cleanup errors.
  ['WebDAV listing failed (HTTP 503)', 1],
])('a genuine failure "%s" stays visible and is retried', async (error, version) => {
  const failed = { version, at: 1, name, hash: 'h', to: 'webdav:x', error, skipped: false };
  expect(parseStatus(failed).error).toBe(error);
  expect(backupHealth(parseConfig(raw), parseStatus(failed), date(2).getTime())).toBe('failed');
});

it.each([
  `${dav.url}/archive.vcb#copied-link`,
  `${dav.url}/archive.vcb#`,
  `${dav.url}/archive.vcb?x=1`,
])('a WebDAV folder address %s is refused before any PUT', async (url) => {
  const backing = store({ [CONFIG_KEY]: { ...raw, webdav: { ...dav, url } } });
  const { files, fetcher, methods } = server();
  const old = await encode(buildFullBackup(payload('last old copy'), '1.3.0', date(1)));
  files.set(`${path}/archive.vcb`, old);
  const status = await runBackup({
    storage: backing.api,
    target: (cfg) => webdavTarget(cfg.webdav, fetcher),
    version: '1.3.0',
    device: async () => device,
    now: () => date(2),
    collect: async () => payload('current'),
  });
  expect(status.error).toMatch(/without \? or #/);
  expect(methods).toEqual([]);
  expect([...files.keys()]).toEqual([`${path}/archive.vcb`]);
  expect(files.get(`${path}/archive.vcb`)).toEqual(old);
});

it('asks for a different folder on the first OxiCloud upload with a padded drive root', async ({
  onTestFinished,
}) => {
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  onTestFinished(() => request.mockRestore());
  request
    .mockResolvedValueOnce(
      listing(row('/webdav/@drive/', '<d:collection/>', '<d:getetag>"root"</d:getetag>')),
    )
    .mockResolvedValueOnce(
      listing(row('/webdav/', '<d:collection/>', '<d:displayname>Personal</d:displayname>')),
    );
  const target = oxicloudTarget(
    { server: 'https://oxi.invalid', user: 'u', password: 'p', folder: 'Personal /Backups' },
    async () => true,
  );
  await expect(target.put(name, new Uint8Array())).rejects.toThrow(
    /matches the personal drive root.*choose a different folder name/i,
  );
});

it('an OxiCloud folder with # or ? keeps it inside the path', () => {
  const u = new URL(
    oxicloudUrl({ server: 'https://oxi.invalid', user: 'u', password: 'p', folder: 'a#b?c' }),
  );
  expect({ path: u.pathname, search: u.search, hash: u.hash }).toEqual({
    path: '/webdav/a%23b%3Fc',
    search: '',
    hash: '',
  });
});
