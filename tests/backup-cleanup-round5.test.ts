/* biome-ignore-all lint/style/noNonNullAssertion: fixture lookups are known to exist */
// Codex review round 5 of PR #47 (item 73): ownership, S3 deletes, listings, warnings, budget.
import { expect, it } from 'vitest';
import {
  CONFIG_KEY,
  parseConfig,
  runBackup,
  STATUS_KEY,
  targetKey,
} from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { dropboxTarget } from '../src/backup/dropbox';
import { backupName, labelOf } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { type BackupTarget, s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';

const label = 'desktop-aa12345678';
const origin = 'https://archive.invalid';
const dav = { url: `${origin}/archive`, user: 'mock', password: 'mock' };
const s3 = {
  endpoint: origin,
  bucket: 'archive',
  region: 'us-east-1',
  prefix: '',
  accessKey: 'mock',
  secretKey: 'mock',
};
const stamp = (n: number) => new Date(Date.UTC(2026, 0, n));
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const payload = (n: number, css: string, passphrase = '') =>
  encode(buildFullBackup(parts(css), '1.3.0', stamp(n)), passphrase);
const modern = (n: number, device = label) => backupName(stamp(n), device, '11111111');
const response = (bytes: Uint8Array, etag = '"revision"') =>
  new Response(bytes as BodyInit, { headers: { ETag: etag } });
const row = (path: string, properties = '<resourcetype/>') =>
  `<response><href>${path}</href><propstat><prop>${properties}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
const collection = '<resourcetype><collection/></resourcetype>';
const multi = (...rows: string[]) =>
  new Response(`<multistatus xmlns="DAV:">${rows.join('')}</multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  });

function memory() {
  const files = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  const target: Required<Pick<BackupTarget, 'put' | 'get' | 'read' | 'list' | 'delete'>> = {
    put: async (n, b) => void files.set(n, b),
    get: async (n) => {
      const bytes = files.get(n);
      if (!bytes) throw new Error('missing fixture');
      return bytes;
    },
    read: async (n) => ({ bytes: await target.get(n), version: '"revision"' }),
    list: async () => [...files.keys()],
    delete: async (n) => {
      deleted.push(n);
      files.delete(n);
    },
  };
  return { target, files, deleted };
}

// Round 5: only copies this profile recorded uploading are its own, so fixtures that expect a
// deletion record those names (`own`); the clone and legacy-name probes record none.
async function run(
  target: BackupTarget,
  device = label,
  config: Record<string, unknown> = {},
  own?: string[],
) {
  const cfg = { target: 'webdav', webdav: dav, keep: 1, ...config };
  const state: Record<string, unknown> = {
    [CONFIG_KEY]: cfg,
    ...(own && {
      [STATUS_KEY]: { own: { to: targetKey(parseConfig(cfg)).replace(/^enc:/, ''), names: own } },
    }),
  };
  return runBackup(
    {
      target: () => target,
      collect: async () => parts('new'),
      device: async () => device,
      version: '1.3.0',
      now: () => stamp(4),
      storage: {
        get: async (key) => ({ [key]: state[key] }),
        set: async (patch) => void Object.assign(state, patch),
      },
    },
    true,
  );
}

it('keeps a v1.3.0 cut filename if its apparent label exactly equals this device’s label', async () => {
  const own = 'workstation-lab-012-aa12345678';
  const other = `${own}-bb12345678`;
  // v1.3.0's formatter used the first 30 UTF-16 code units of this already clean label.
  const old = `vc-backup-20260101-000000-${other.slice(0, 30)}.vcb`;
  expect(labelOf(old)).toEqual(labelOf(modern(4, own)));
  const { target, files, deleted } = memory();
  files.set(old, await payload(1, 'only usable backup for bb12345678'));
  expect(await decode(files.get(old)!)).toMatchObject({
    customCss: 'only usable backup for bb12345678',
  });
  const result = await run(target, own);
  expect({ deleted, present: files.has(old), warning: Boolean(result.error) }).toEqual({
    deleted: [],
    present: true,
    warning: true,
  });
});

it('warns when a copy under the previous key was preserved even if the keep quota is met', async () => {
  const { target, files, deleted } = memory();
  const old = modern(1);
  files.set(old, await payload(1, 'old-key backup', 'old'));
  files.set(modern(2), await payload(2, 'previous good backup', 'new'));
  const result = await run(target, label, { passphrase: 'new' }, [old, modern(2)]);
  expect({ deleted, oldPreserved: files.has(old), warning: Boolean(result.error) }).toEqual({
    deleted: [modern(2)],
    oldPreserved: true,
    warning: true,
  });
});

it('requires positively complete S3 listing before pruning even with names and revisions', async () => {
  const { target: store, files, deleted } = memory();
  const past = modern(2);
  const future = modern(20);
  files.set(past, await payload(2, 'previous actual restore point'));
  files.set(future, await payload(20, 'copy before clock rollback'));
  const target = s3Target(s3, async (u, init) => {
    const url = new URL(String(u));
    const name = url.pathname.split('/').at(-1)!;
    if (init?.method === 'PUT') {
      await store.put(name, init.body as Uint8Array);
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'DELETE') {
      expect(new Headers(init.headers).get('If-Match')).toBe('"revision"');
      await store.delete(name, undefined, '');
      return new Response(null, { status: 204 });
    }
    if (url.searchParams.has('list-type')) {
      const items = [...files.keys()].filter((n) => n !== future);
      return new Response(
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/" ' +
          'xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">' +
          '<s3:IsTruncated>true</s3:IsTruncated><NextContinuationToken>next</NextContinuationToken>' +
          items.map((n) => `<Contents><Key>${n}</Key></Contents>`).join('') +
          '</ListBucketResult>',
      );
    }
    return response(await store.get(name));
  });
  const result = await run(target, label, { target: 's3', s3 }, [past, future]);
  expect({ deleted, previous: files.has(past), warning: Boolean(result.error) }).toEqual({
    deleted: [],
    previous: true,
    warning: true,
  });
});

it('requires a depth-1 WebDAV folder row before treating the returned children as complete', async () => {
  const { target: store, files, deleted } = memory();
  const past = modern(2);
  const future = modern(20);
  files.set(past, await payload(2, 'previous actual restore point'));
  files.set(future, await payload(20, 'copy before clock rollback'));
  const target = webdavTarget(dav, async (u, init) => {
    const { pathname: path } = new URL(String(u));
    const name = path.split('/').at(-1)!;
    const headers = new Headers(init?.headers);
    if (init?.method === 'PUT') {
      await store.put(name, init.body as Uint8Array);
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'DELETE') {
      expect(headers.get('If-Match')).toBe('"revision"');
      await store.delete(name, undefined, '');
      return new Response(null, { status: 204 });
    }
    if (init?.method === 'PROPFIND') {
      if (headers.get('Depth') === '1')
        return multi(
          ...[...files.keys()].filter((n) => n !== future).map((n) => row(`/archive/${n}`)),
        );
      return multi(row(path, '<resourcetype/><getetag>"revision"</getetag>'));
    }
    return response(await store.get(name));
  });
  const result = await run(target, label, {}, [past, future]);
  expect({ deleted, previous: files.has(past), warning: Boolean(result.error) }).toEqual({
    deleted: [],
    previous: true,
    warning: true,
  });
});

it('bounds actual received bytes even for incomplete oversized response bodies', async () => {
  const { target: store, files } = memory();
  const rejected = Array.from({ length: 5 }, (_, i) => modern(10 + i));
  let transferred = 0;
  const chunk = new Uint8Array(1_000_000);
  const target = webdavTarget(dav, async (u, init) => {
    const { pathname: path } = new URL(String(u));
    const name = path.split('/').at(-1)!;
    if (init?.method === 'PUT') {
      await store.put(name, init.body as Uint8Array);
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'PROPFIND') {
      return multi(
        row('/archive', collection),
        ...[...rejected, ...files.keys()].map((n) => row(`/archive/${n}`)),
      );
    }
    if (rejected.includes(name)) {
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            transferred += chunk.length;
            controller.enqueue(chunk);
          },
        }),
      );
    }
    return response(await store.get(name));
  });
  const result = await run(target, label, {}, rejected);
  expect({ transferred, warning: Boolean(result.error) }).toEqual({
    transferred: expect.any(Number),
    warning: true,
  });
  expect(transferred).toBeLessThanOrEqual(200 * 1024 * 1024);
});

it.each([false, true])(
  'keeps a replaced S3 object (server enforces If-Match: %s)',
  async (enforces) => {
    const { target: store, files, deleted } = memory();
    const old = modern(1);
    files.set(old, await payload(1, 'old current-key copy', 'current'));
    const replacement = await payload(2, 'only copy under previous key', 'previous');
    const target = s3Target(s3, async (u, init) => {
      const url = new URL(String(u));
      const name = url.pathname.split('/').at(-1)!;
      if (init?.method === 'PUT') {
        await store.put(name, init.body as Uint8Array);
        return new Response(null, { status: 201 });
      }
      if (init?.method === 'DELETE') {
        const condition = new Headers(init.headers).get('If-Match');
        expect(condition).toBe('"before"');
        expect(new Headers(init.headers).get('Authorization')).toContain('if-match');
        if (enforces && condition !== '"replacement"') return new Response(null, { status: 412 });
        await store.delete(name, undefined, '');
        return new Response(null, { status: 204 });
      }
      if (url.searchParams.has('list-type')) {
        return new Response(
          '<ListBucketResult><IsTruncated>false</IsTruncated>' +
            [...files.keys()].map((n) => `<Contents><Key>${n}</Key></Contents>`).join('') +
            '</ListBucketResult>',
        );
      }
      const get = response(await store.get(name), name === old ? '"before"' : '"new"');
      if (name === old) files.set(old, replacement);
      return get;
    });
    expect(await decode(replacement, 'previous')).toMatchObject({
      customCss: 'only copy under previous key',
    });
    const result = await run(target, label, { target: 's3', s3, passphrase: 'current' }, [old]);
    expect({
      deleted,
      present: files.get(old) === replacement,
      warning: Boolean(result.error),
    }).toEqual({ deleted: [], present: true, warning: true });
  },
);

it('keeps the other clone’s only copy when both profiles have the same rendered label', async () => {
  const { target, files, deleted } = memory();
  const other = modern(1);
  files.set(other, await payload(1, 'only backup from the other clone'));
  const result = await run(target);
  expect({ deleted, present: files.has(other), warning: Boolean(result.error) }).toEqual({
    deleted: [],
    present: true,
    warning: true,
  });
});

it('keeps a Dropbox replacement when the provider enforces the read-time parent_rev', async () => {
  const { target: store, files, deleted } = memory();
  const old = modern(1);
  const backup = await payload(1, 'old original', 'current');
  const replacement = await payload(2, 'replacement', 'previous');
  files.set(old, backup);
  let guard: unknown;
  const dropbox = { appKey: 'mock', refreshToken: 'mock' };
  const target = dropboxTarget(dropbox, async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/oauth2/token') return Response.json({ access_token: 'mock-bearer' });
    if (pathname === '/2/files/list_folder') {
      return Response.json({
        entries: [...files.keys()].map((name) => ({ name })),
        has_more: false,
      });
    }
    if (pathname === '/2/files/delete_v2') {
      const { path, parent_rev } = JSON.parse(String(init?.body));
      guard = parent_rev;
      if (parent_rev !== 'replacement-rev') return new Response(null, { status: 409 });
      await store.delete(path.slice(1), undefined, '');
      return Response.json({});
    }
    const { path } = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg')!);
    const name = path.slice(1);
    if (pathname === '/2/files/upload') {
      await store.put(name, init?.body as Uint8Array);
      return Response.json({});
    }
    if (pathname !== '/2/files/download') throw new Error('unexpected fixture request');
    const body = await store.get(name);
    if (name === old) files.set(old, replacement);
    return new Response(body as BodyInit, {
      headers: {
        'Dropbox-API-Result': JSON.stringify({ rev: name === old ? 'original-rev' : 'new-rev' }),
      },
    });
  });
  const result = await run(target, label, { target: 'dropbox', dropbox, passphrase: 'current' }, [
    old,
  ]);
  expect({
    deleted,
    guard,
    present: files.get(old) === replacement,
    warning: Boolean(result.error),
  }).toEqual({ deleted: [], guard: 'original-rev', present: true, warning: true });
});

// Persisted status: a status saved before `own` existed (name and to only) still loads.
async function runWithStatus(target: BackupTarget, status: Record<string, unknown>) {
  const state: Record<string, unknown> = {
    [CONFIG_KEY]: { target: 'webdav', webdav: dav, keep: 1 },
    [STATUS_KEY]: status,
  };
  const result = await runBackup(
    {
      target: () => target,
      collect: async () => parts('new'),
      device: async () => label,
      version: '1.3.0',
      now: () => stamp(4),
      storage: {
        get: async (key) => ({ [key]: state[key] }),
        set: async (patch) => void Object.assign(state, patch),
      },
    },
    true,
  );
  return { result, stored: state[STATUS_KEY] as { own?: { names: string[] } } };
}

it('an old status (no own list) lets cleanup delete only its last recorded copy here', async () => {
  const { target, files, deleted } = memory();
  const last = modern(2);
  files.set(modern(1), await payload(1, 'older copy, never recorded'));
  files.set(last, await payload(2, 'last recorded copy'));
  const to = targetKey(parseConfig({ target: 'webdav', webdav: dav }));
  const { result, stored } = await runWithStatus(target, { name: last, to, hash: 'x', at: 1 });
  expect(deleted).toEqual([last]);
  expect(files.has(modern(1))).toBe(true);
  expect(result.error).toMatch(/1 copies with this device's id that this profile did not record/);
  expect(stored.own?.names).toEqual([result.name]);
});

it('the last recorded copy counts only for the destination it was recorded for', async () => {
  const { target, files, deleted } = memory();
  const last = modern(2);
  files.set(last, await payload(2, 'same name, another destination'));
  const { result } = await runWithStatus(target, {
    name: last,
    to: 'webdav:https://other.invalid/x',
  });
  expect(deleted).toEqual([]);
  expect(files.has(last)).toBe(true);
  expect(result.error).toMatch(/did not record/);
});
