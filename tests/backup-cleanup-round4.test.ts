import { afterEach, expect, it, vi } from 'vitest';
import {
  CONFIG_KEY,
  parseConfig,
  runBackup,
  STATUS_KEY,
  targetKey,
} from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { dropboxTarget } from '../src/backup/dropbox';
import { backupName } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { type BackupTarget, s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups, openRemoteBackup } from '../src/sidepanel/panels/settings/full-backup';

vi.mock('wxt/browser', () => ({ browser: { permissions: { request: async () => true } } }));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));

const origin = 'https://archive.invalid';
const dav = { url: `${origin}/alias`, user: 'mock', password: 'mock' };
const label = 'desktop-aa12345678';
const date = (day: number) => new Date(Date.UTC(2026, 0, day));
const filename = (day: number) => backupName(date(day), label);
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const payload = (day: number, css: string, key = '') =>
  encode(buildFullBackup(parts(css), '1.3.0', date(day)), key);
const body = (bytes: Uint8Array | undefined) =>
  bytes ? new Response(bytes as BodyInit) : new Response(null, { status: 404 });
const row = (path: string, etag?: string) =>
  `<response><href>${path}</href><propstat><prop><resourcetype/>${etag ? `<getetag>${etag}</getetag>` : ''}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
const multi = (...rows: string[]) =>
  new Response(`<multistatus xmlns="DAV:">${rows.join('')}</multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  });

// Round 5: only names this profile recorded uploading (`own`) can be deleted.
const recorded = (config: unknown, names: string[]) => ({
  [STATUS_KEY]: {
    own: { to: targetKey(parseConfig(config)).replace(/^enc:/, ''), names },
  },
});

function run(target: BackupTarget, config: unknown, day = 4, own: string[] = []) {
  const state: Record<string, unknown> = { [CONFIG_KEY]: config, ...recorded(config, own) };
  return runBackup(
    {
      target: () => target,
      storage: {
        get: async (key) => ({ [key]: state[key] }),
        set: async (patch) => void Object.assign(state, patch),
      },
      collect: async () => parts('new'),
      device: async () => label,
      version: '1.3.0',
      now: () => date(day),
    },
    true,
  );
}

afterEach(() => vi.unstubAllGlobals());

it('opens a folder-only WebDAV alias via the two calls made by BackupCard', async () => {
  const cfg = parseConfig({ target: 'webdav', webdav: dav });
  const name = filename(1);
  const bytes = await payload(1, 'only under the canonical folder');
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (u: string | URL, init?: RequestInit) => {
    const url = new URL(u);
    expect(url.origin).toBe(origin);
    expect(new Headers(init?.headers).has('Authorization')).toBe(true);
    expect(init?.credentials).toBe('omit');
    calls.push(`${init?.method} ${url.pathname}`);
    if (init?.method === 'PROPFIND') {
      const response = multi(row(`/canonical/${name}`));
      Object.defineProperties(response, {
        redirected: { value: true },
        url: { value: `${origin}/canonical/` },
      });
      return response;
    }
    return body(url.pathname === `/canonical/${name}` ? bytes : undefined);
  });
  expect(await listRemoteBackups(cfg)).toEqual([name]);
  const result = await openRemoteBackup(cfg, name, '').catch((err: Error) => err.message);
  expect({ calls, result }).toMatchObject({
    calls: ['PROPFIND /alias', `GET /canonical/${name}`],
    result: { ok: true, value: { customCss: 'only under the canonical folder' } },
  });
});

it('a conditional WebDAV delete must protect the version whose bytes passed cleanup verification', async () => {
  const old = filename(1);
  const files = new Map([
    [old, { bytes: await payload(1, 'prunable', 'current'), etag: '"old"' }],
    [filename(3), { bytes: await payload(3, 'keep', 'current'), etag: '"keep"' }],
  ]);
  const replacement = {
    bytes: await payload(2, 'only copy under the previous passphrase', 'previous'),
    etag: '"replacement"',
  };
  expect(await decode(replacement.bytes, 'previous')).toMatchObject({
    customCss: 'only copy under the previous passphrase',
  });
  const deletes: string[] = [];
  let readOld = false;
  const target = webdavTarget(dav, async (u, init) => {
    const path = new URL(String(u)).pathname;
    const name = decodeURIComponent(path.split('/').at(-1) ?? '');
    const headers = new Headers(init?.headers);
    const file = files.get(name);
    switch (init?.method) {
      case 'PUT':
        files.set(name, { bytes: init.body as Uint8Array, etag: '"upload"' });
        return new Response(null, { status: 201 });
      case 'GET': {
        const response = body(file?.bytes);
        if (file) response.headers.set('ETag', file.etag);
        if (name === old && !readOld) {
          readOld = true;
          files.set(old, replacement);
        }
        return response;
      }
      case 'PROPFIND':
        return headers.get('Depth') === '1'
          ? multi(
              row('/alias/').replace(
                '<resourcetype/>',
                '<resourcetype><collection/></resourcetype>',
              ),
              ...[...files.keys()].map((n) => row(`/alias/${n}`)),
            )
          : file
            ? multi(row(path, file.etag))
            : new Response(null, { status: 404 });
      case 'DELETE':
        if (headers.get('If-Match') !== file?.etag) return new Response(null, { status: 412 });
        deletes.push(`${name} ${file?.etag}`);
        files.delete(name);
        return new Response(null, { status: 204 });
      default:
        throw new Error('unexpected request');
    }
  });
  const result = await run(
    target,
    { target: 'webdav', webdav: dav, keep: 2, passphrase: 'current' },
    4,
    [...files.keys()],
  );
  expect(files.has(result.name ?? '')).toBe(true);
  expect(readOld).toBe(true);
  expect({ deletes, replacementPresent: files.get(old) === replacement }).toEqual({
    deletes: [],
    replacementPresent: true,
  });
});

it('truncated S3 cleanup cannot prune before ruling out future-dated copies', async () => {
  const past = filename(2);
  const future = filename(20);
  const pageOneFiller = Array.from(
    { length: 998 },
    (_, i) => `other-${String(i).padStart(4, '0')}`,
  );
  const files = new Map([
    [past, await payload(2, 'previous actual run')],
    [future, await payload(20, 'before the clock rolled back')],
  ]);
  const deletes: string[] = [];
  const config = {
    endpoint: origin,
    bucket: 'test',
    region: 'us-east-1',
    prefix: '',
    accessKey: 'mock',
    secretKey: 'mock',
  };
  const target = s3Target(config, async (u, init) => {
    const url = new URL(String(u));
    const name = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
    if (init?.method === 'PUT') {
      files.set(name, init.body as Uint8Array);
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'DELETE') {
      deletes.push(name);
      files.delete(name);
      return new Response(null, { status: 204 });
    }
    if (url.searchParams.has('list-type')) {
      const keys = [...pageOneFiller, ...files.keys()].sort();
      const pageTwo = url.searchParams.get('continuation-token') === 'next';
      const page = pageTwo ? keys.slice(1000) : keys.slice(0, 1000);
      const marker = pageTwo
        ? '<IsTruncated>false</IsTruncated>'
        : '<IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken>';
      return new Response(
        `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${marker}${page.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('')}</ListBucketResult>`,
      );
    }
    return body(files.get(name));
  });
  const result = await run(target, { target: 's3', s3: config, keep: 1 }, 3, [past, future]);
  expect(files.has(result.name ?? '')).toBe(true);
  expect({
    deletes,
    past: files.has(past),
    future: files.has(future),
    warning: result.error?.startsWith('Retention failed: ') ?? false,
  }).toEqual({ deletes: [], past: true, future: true, warning: true });
});

// Ownership: Codex round 3 mocks, plus the rename control and the read budget.
function remote() {
  const files = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  const target: Required<Pick<BackupTarget, 'put' | 'get' | 'read' | 'list' | 'delete'>> = {
    put: async (name, bytes) => void files.set(name, bytes),
    get: async (name) => files.get(name) ?? new Uint8Array(),
    read: async (name) => ({ bytes: files.get(name) ?? new Uint8Array(), version: '"v"' }),
    list: async () => [...files.keys()],
    delete: async (name) => {
      deleted.push(name);
      files.delete(name);
    },
  };
  return { target, files, deleted };
}

function profile(target: BackupTarget, name: string, keep = 1, own: string[] = []) {
  const config = { interval: 'daily', keep, target: 'webdav' };
  const state: Record<string, unknown> = { [CONFIG_KEY]: config, ...recorded(config, own) };
  const clock = { day: 4, css: 'new', label: name };
  const deps = {
    target: () => target,
    storage: {
      get: async (key: string) => ({ [key]: state[key] }),
      set: async (patch: Record<string, unknown>) => void Object.assign(state, patch),
    },
    collect: async () => parts(clock.css),
    device: async () => clock.label,
    version: '1.3.0',
    now: () => date(clock.day),
  };
  return { deps, clock };
}

it('keeps an older long name whose cut label only appears to end in the current id', async () => {
  const { target, files, deleted } = remote();
  // dev's formatter cut 'x…-aa12345678-bb12345678' to 30 characters, ending in this profile's id.
  const otherProfileFile = filename(1).replace(label, `${'x'.repeat(19)}-aa12345678`);
  files.set(otherProfileFile, await payload(1, 'old profile whose actual id was truncated'));
  const result = await runBackup(profile(target, label).deps, true);
  expect(deleted).toEqual([]);
  expect(files.has(otherProfileFile)).toBe(true);
  expect(result.error).toMatch(/^Retention failed: 1 copies with this device's id/);
});

it('a concurrently running copied profile cannot remove the other profile’s last usable backup', async () => {
  const { target, files } = remote();
  const listingStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const a = profile(
    {
      ...target,
      list: async () => {
        listingStarted.resolve();
        await release.promise;
        return target.list();
      },
    },
    'original-aa12345678',
  );
  const b = profile(target, 'copied-aa12345678');
  a.clock.css = 'original profile only';
  b.clock.day = 5;
  b.clock.css = 'copied profile only';
  const writingA = runBackup(a.deps, true);
  await listingStarted.promise;
  let resultB: Awaited<ReturnType<typeof runBackup>>;
  try {
    resultB = await runBackup(b.deps, true);
  } finally {
    release.resolve();
  }
  const resultA = await writingA;
  expect(await decode(files.get(resultB.name ?? '') as Uint8Array)).toMatchObject({
    customCss: 'copied profile only',
  });
  expect(files.has(resultA.name ?? '')).toBe(true);
});

it('a rename with the same stable id still prunes the copy this profile recorded', async () => {
  const { target, files } = remote();
  const p = profile(target, 'before-aa12345678');
  const first = await runBackup(p.deps, true);
  p.clock.day++;
  p.clock.label = 'after-aa12345678';
  const second = await runBackup(p.deps, true);
  expect(files.has(first.name ?? '')).toBe(false);
  expect(second.error).toBeUndefined();
});

it('ordinary same-device cleanup prunes past keep', async () => {
  const { target, files, deleted } = remote();
  for (const d of [1, 2]) files.set(filename(d), await payload(d, `day ${d}`));
  const result = await runBackup(profile(target, label, 1, [filename(1), filename(2)]).deps, true);
  expect(result.error).toBeUndefined();
  expect(deleted.sort()).toEqual([filename(1), filename(2)]);
  expect(files.size).toBe(1);
});

it('ordinary runs from an empty status record their copies and prune past keep', async () => {
  const { target, files, deleted } = remote();
  const p = profile(target, label, 2);
  const names: string[] = [];
  for (const d of [1, 2, 3, 4]) {
    p.clock.day = d;
    const r = await runBackup(p.deps, true);
    expect(r.error).toBeUndefined();
    names.push(r.name ?? '');
  }
  expect(deleted).toEqual([names[0], names[1]]);
  expect([...files.keys()].sort()).toEqual(names.slice(2).sort());
});

it('over the automatic cleanup read budget, deletes nothing and warns', async () => {
  const { target, files, deleted } = remote();
  for (let d = 1; d <= 8; d++) files.set(filename(d), await payload(d, `day ${d}`));
  const result = await runBackup(profile(target, label, 1, [...files.keys()]).deps, true);
  expect(deleted).toEqual([]);
  expect(result.error).toMatch(/^Retention failed: too many or too large copies/);
});

it('keeps a copy and warns when the server gives no revision for it', async () => {
  const { target, files, deleted } = remote();
  files.set(filename(1), await payload(1, 'day 1'));
  const result = await runBackup(
    profile({ ...target, read: async (n) => ({ bytes: await target.get(n) }) }, label, 1, [
      filename(1),
    ]).deps,
    true,
  );
  expect(deleted).toEqual([]);
  expect(result.error).toMatch(/^Retention failed: 1 old copies were kept/);
});

it('S3 and Dropbox delete only the revision cleanup read', async () => {
  const sent: { url: string; init?: RequestInit }[] = [];
  const s3Config = {
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    bucket: 'b',
    region: 'x',
    prefix: '',
    accessKey: 'a',
    secretKey: 's',
  };
  // Another S3-compatible provider is not known to honour If-Match on DELETE: nothing is sent.
  const other = s3Target({ ...s3Config, endpoint: origin }, async () => {
    throw new Error('unexpected request');
  });
  await expect(other.delete?.('x.vcb', undefined, '"r1"')).rejects.toThrow(
    'not known to enforce If-Match',
  );
  const s3 = s3Target(s3Config, async (url, init) => {
    sent.push({ url: String(url), init });
    return new Response(new Uint8Array([1]), { headers: { ETag: '"r1"' } });
  });
  expect((await s3.read?.('x.vcb'))?.version).toBe('"r1"');
  await s3.delete?.('x.vcb', undefined, '"r1"');
  const del = new Headers(sent.at(-1)?.init?.headers);
  expect(del.get('if-match')).toBe('"r1"');
  expect(del.get('Authorization')).toContain('if-match');
  await expect(s3.delete?.('x.vcb', undefined, '')).rejects.toThrow('no revision');

  const box = dropboxTarget({ appKey: 'k', refreshToken: 'r' }, async (url, init) => {
    sent.push({ url: String(url), init });
    if (String(url).endsWith('/oauth2/token')) return Response.json({ access_token: 't' });
    return new Response(new Uint8Array([1]), {
      headers: { 'Dropbox-API-Result': JSON.stringify({ rev: 'abc' }) },
    });
  });
  expect((await box.read?.('x.vcb'))?.version).toBe('abc');
  await box.delete?.('x.vcb', undefined, 'abc');
  expect(JSON.parse(String(sent.at(-1)?.init?.body))).toEqual({
    path: '/x.vcb',
    parent_rev: 'abc',
  });
});
