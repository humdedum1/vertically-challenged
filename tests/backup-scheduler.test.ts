import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BackupTarget,
  backupHealth,
  CONFIG_KEY,
  DEFAULT_CONFIG,
  originPattern,
  parseConfig,
  prepareSave,
  requiredAccess,
  runBackup,
  STATUS_KEY,
  type StorageLike,
  targetKey,
} from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { makeTarget } from '../src/backup/make-target';
import { BACKUP_FILE, backupName, selectToDelete } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { oxicloudTarget, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { uploadSession } from './backup-uploads';

// A fixed attempt id, so names are exact and same-second runs must still differ without it.
beforeEach(() => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000');
});

function store(
  initial: Record<string, unknown> = {},
): StorageLike & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: async (k) => ({ [k]: data[k] }),
    set: async (items) => void Object.assign(data, items),
  };
}
const oldBackup = () =>
  encode(
    buildFullBackup(
      { settings: DEFAULT_SETTINGS, themes: [], layouts: [], sessions: [], customCss: 'old' },
      '1.0.0',
      new Date(0),
    ),
  );
function target(): BackupTarget & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    put: async (n, b) => void files.set(n, b),
    list: async () => [...files.keys()],
    delete: async (n) => void files.delete(n),
    get: async (n) => files.get(n) ?? new Uint8Array(),
    read: async (n) => ({ bytes: files.get(n) ?? new Uint8Array(), version: '"v"' }),
  };
}
const setup = (cfg: unknown, t: BackupTarget, content = { css: 'a' }, clock = { n: 0 }) => {
  const storage = store({ [CONFIG_KEY]: cfg });
  const deps = {
    storage,
    session: uploadSession(),
    target: () => t,
    version: '1.0.0',
    device: async () => 'laptop-aa00000000',
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, clock.n++)),
    collect: async () => ({
      settings: DEFAULT_SETTINGS,
      themes: [],
      layouts: [],
      sessions: [],
      customCss: content.css,
    }),
  };
  return { storage, deps, content };
};

describe('retention', () => {
  it('names files sortably and keeps only the newest N of our own files', () => {
    const names = [1, 2, 3, 4].map((s) =>
      backupName(new Date(Date.UTC(2026, 0, 1, 0, 0, s)), 'My PC!'),
    );
    expect(names[0]).toMatch(/^vc-backup-20260101-000001-My-PC\.vcb$/);
    const all = [...names, 'holiday.jpg'];
    expect(selectToDelete(all, 2)).toEqual([names[1], names[0]]);
    expect(selectToDelete(all, 0)).toHaveLength(3); // always keeps at least the newest
  });
});

describe('runBackup', () => {
  it('writes a decodable backup and records status', async () => {
    const t = target();
    const legacy = { interval: 'daily', passphrase: 'pw', keep: 3 };
    const { storage, deps } = setup(legacy, t);
    const s = await runBackup(deps);
    expect(storage.data[CONFIG_KEY]).toEqual(legacy);
    expect(s.error).toBeUndefined();
    const [bytes] = [...t.files.values()];
    expect(await decode(bytes as Uint8Array, 'pw')).toMatchObject({ format: 'vc-full-backup' });
    expect((storage.data[STATUS_KEY] as { name: string }).name).toMatch(/laptop-aa00000000\.vcb$/);
  });

  it('skips unchanged content unless forced, and prunes old copies', async () => {
    const t = target();
    const { deps, content } = setup({ interval: 'daily', keep: 2 }, t);
    await runBackup(deps);
    expect((await runBackup(deps)).skipped).toBe(true);
    expect(t.files.size).toBe(1);
    await runBackup(deps, true);
    content.css = 'b';
    await runBackup(deps);
    expect(t.files.size).toBe(2);
  });

  it('keeps a verified WebDAV backup when retention cannot read the listing', async () => {
    const webdav = { url: 'https://cloud.example/Backups', user: 'me', password: 'pw' };
    const requests: string[] = [];
    const files = new Map<string, ArrayBuffer>();
    const t = webdavTarget(webdav, async (url, init) => {
      const request = new Request(url, init);
      const { method } = request;
      requests.push(method);
      if (method === 'PUT') {
        files.set(request.url, await request.arrayBuffer());
        return new Response(null, { status: 201 });
      }
      if (method === 'PROPFIND') return new Response('<multistatus', { status: 207 });
      if (method === 'GET') return new Response(files.get(request.url));
      return new Response(null, { status: 405 });
    });
    const { storage, deps } = setup({ interval: 'daily', target: 'webdav', webdav, keep: 1 }, t);
    const first = await runBackup(deps);
    const second = await runBackup(deps);

    expect(requests).toEqual(['PUT', 'GET', 'PROPFIND']);
    expect(first).toMatchObject({
      name: 'vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
      at: Date.UTC(2026, 0, 1),
      error: 'Retention failed: WebDAV listing could not be read',
    });
    expect(second).toEqual({
      ...first,
      skipped: true,
      checkedAt: Date.UTC(2026, 0, 1, 0, 0, 1),
    });
    expect(storage.data[STATUS_KEY]).toEqual(second);

    const forced = await runBackup(deps, true);
    expect(forced.name).toBe('vc-backup-20260101-000002--00000000-laptop-aa00000000.vcb');
    expect(requests).toEqual(['PUT', 'GET', 'PROPFIND', 'PUT', 'GET', 'PROPFIND']);
  });

  it('keeps the verified upload and warns when a deletion recheck is unreadable', async () => {
    const webdav = { url: 'https://cloud.example/Backups', user: 'me', password: 'pw' };
    const old = [
      'vc-backup-20251230-000000-laptop-aa00000000.vcb',
      'vc-backup-20251231-000000-laptop-aa00000000.vcb',
    ];
    const bytes = await oldBackup();
    const files = new Map(old.map((n) => [`/Backups/${n}`, bytes.slice().buffer]));
    const methods: string[] = [];
    const entry = (path: string, type: string) =>
      `<response><href>${path}</href><propstat><prop><resourcetype>${type}</resourcetype>` +
      '<getetag>"e"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat></response>';
    const t = webdavTarget(webdav, async (url, init) => {
      const request = new Request(url, init);
      methods.push(`${request.method} ${request.headers.get('Depth') ?? ''}`.trim());
      if (request.method === 'PUT') {
        files.set(new URL(request.url).pathname, await request.arrayBuffer());
        return new Response(null, { status: 201 });
      }
      if (request.method === 'GET')
        return new Response(files.get(new URL(request.url).pathname), {
          headers: { ETag: '"e"' },
        });
      if (request.headers.get('Depth') === '0')
        return new Response('<multistatus', { status: 207 });
      const rows = [...files.keys()].map((p) => entry(p, '')).join('');
      return new Response(
        `<multistatus xmlns="DAV:">${entry('/Backups/', '<collection/>')}${rows}</multistatus>`,
        { status: 207 },
      );
    });
    const { deps, storage } = setup({ interval: 'daily', target: 'webdav', webdav, keep: 1 }, t);
    // This browser session uploaded the old copies, so cleanup may delete them.
    deps.session = uploadSession(
      storage.data[CONFIG_KEY],
      [old].flat().map((n) => [n, bytes] as const),
    );
    const status = await runBackup(deps);
    expect(status).toMatchObject({
      name: 'vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
      hash: expect.any(String),
      error: 'Retention failed: WebDAV listing could not be read',
    });
    // Pruning stops at the first unreadable recheck: no DELETE, and no second recheck.
    expect(methods).toEqual(['PUT', 'GET', 'PROPFIND 1', 'GET', 'GET', 'GET', 'PROPFIND 0']);
  });

  it.each([
    // An NBSP inside the status start tag: tolerated for listing, never as DELETE evidence.
    ['malformed XML whitespace', '<status\u00a0>', 'application/xml; charset=utf-8'],
    // A charset that contradicts the UTF-8 bytes: the answer is no proof of the resource.
    ['a contradictory charset', '<status>', 'application/xml; charset=iso-8859-1'],
  ])(
    'keeps the verified upload and warns when a deletion recheck has %s',
    async (_label, status, type) => {
      const webdav = { url: 'https://cloud.example/Backups', user: 'me', password: 'pw' };
      const old = 'vc-backup-20251231-000000-laptop-aa00000000.vcb';
      const bytes = await oldBackup();
      const files = new Map([[`/Backups/${old}`, bytes.slice().buffer]]);
      const methods: string[] = [];
      const row = (path: string, type: string) =>
        `<response><href>${path}</href><propstat><prop><resourcetype>${type}</resourcetype>` +
        `<getetag>"e"</getetag></prop>${status}HTTP/1.1 200 OK</status></propstat></response>`;
      const t = webdavTarget(webdav, async (url, init) => {
        const request = new Request(url, init);
        const path = new URL(request.url).pathname;
        methods.push(`${request.method} ${request.headers.get('Depth') ?? ''}`.trim());
        if (request.method === 'PUT') {
          files.set(path, await request.arrayBuffer());
          return new Response(null, { status: 201 });
        }
        if (request.method === 'GET')
          return new Response(files.get(path), {
            headers: { ETag: '"e"' },
          });
        if (request.method === 'DELETE') return new Response(null, { status: 204 });
        if (request.headers.get('Depth') === '0')
          return new Response(`<multistatus xmlns="DAV:">${row(path, '')}</multistatus>`, {
            status: 207,
            headers: { 'Content-Type': type },
          });
        const rows = [...files.keys()].map((p) => row(p, ''));
        return new Response(
          `<multistatus xmlns="DAV:">${row('/Backups/', '<collection/>')}${rows.join('')}</multistatus>`,
          { status: 207 },
        );
      });
      const { deps, storage } = setup({ interval: 'daily', target: 'webdav', webdav, keep: 1 }, t);
      // This browser session uploaded the old copy, so cleanup may delete it.
      deps.session = uploadSession(storage.data[CONFIG_KEY], [[old, bytes]]);
      expect(await runBackup(deps)).toMatchObject({
        name: 'vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
        hash: expect.any(String),
        error: 'Retention failed: WebDAV listing could not be read',
      });
      expect(methods).toEqual(['PUT', 'GET', 'PROPFIND 1', 'GET', 'GET', 'PROPFIND 0']);
    },
  );

  it('keeps the verified upload and warns when the cleanup DELETE is redirected', async () => {
    const webdav = { url: 'https://cloud.example/Backups', user: 'me', password: 'pw' };
    const old = 'vc-backup-20251231-000000-laptop-aa00000000.vcb';
    const bytes = await oldBackup();
    const files = new Map([[`/Backups/${old}`, bytes.slice().buffer]]);
    const sent: string[] = [];
    const row = (path: string, type: string) =>
      `<response><href>${path}</href><propstat><prop><resourcetype>${type}</resourcetype>` +
      '<getetag>"e"</getetag></prop><status>HTTP/1.1 200 OK</status></propstat></response>';
    const t = webdavTarget(webdav, async (url, init) => {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      sent.push(
        `${request.method} ${request.headers.get('Depth') ?? ''} ${init?.redirect ?? ''}`.trim(),
      );
      if (request.method === 'PUT') {
        files.set(path, await request.arrayBuffer());
        return new Response(null, { status: 201 });
      }
      if (request.method === 'GET')
        return new Response(files.get(path), {
          headers: { ETag: '"e"' },
        });
      if (request.method === 'DELETE')
        return new Response(null, { status: 307, headers: { Location: '/Elsewhere/x' } });
      if (request.headers.get('Depth') === '0')
        return new Response(`<multistatus xmlns="DAV:">${row(path, '')}</multistatus>`, {
          status: 207,
          headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        });
      const rows = [...files.keys()].map((p) => row(p, ''));
      return new Response(
        `<multistatus xmlns="DAV:">${row('/Backups/', '<collection/>')}${rows.join('')}</multistatus>`,
        { status: 207 },
      );
    });
    const { deps, storage } = setup({ interval: 'daily', target: 'webdav', webdav, keep: 1 }, t);
    // This browser session uploaded the old copies, so cleanup may delete them.
    deps.session = uploadSession(
      storage.data[CONFIG_KEY],
      [old].flat().map((n) => [n, bytes] as const),
    );
    const status = await runBackup(deps);
    expect(status).toMatchObject({
      name: 'vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
      hash: expect.any(String),
      error: expect.stringMatching(/^Retention failed: .*redirect/),
    });
    expect(sent).toEqual([
      'PUT',
      'GET',
      'PROPFIND 1',
      'GET  manual',
      'GET  manual',
      'PROPFIND 0 manual',
      'DELETE  manual',
    ]);
  });

  it('uploads and verifies OxiCloud backups without automatic retention', async () => {
    const oxicloud = { server: 'https://oxi.example', user: 'me', password: 'pw', folder: 'B' };
    const files = new Map<string, ArrayBuffer>();
    const requests: string[] = [];
    const entry = (path: string, props: string) =>
      `<response><href>${path}</href><propstat><prop>${props}</prop>` +
      '<status>HTTP/1.1 200 OK</status></propstat></response>';
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (request.method === 'PUT') {
        files.set(path, await request.arrayBuffer());
        return new Response(null, { status: 201 });
      }
      if (request.method === 'GET') return new Response(files.get(path));
      if (request.method !== 'PROPFIND') return new Response(null, { status: 405 });
      const props =
        path === '/webdav/@drive/'
          ? '<resourcetype><collection/></resourcetype><getetag>"root"</getetag>'
          : '<resourcetype><collection/></resourcetype><displayname>Personal</displayname>';
      return new Response(`<multistatus xmlns="DAV:">${entry(path, props)}</multistatus>`, {
        status: 207,
      });
    });
    try {
      const t = oxicloudTarget(oxicloud, async () => true);
      const { deps } = setup({ interval: 'daily', target: 'oxicloud', oxicloud, keep: 1 }, t);
      await runBackup(deps, true);
      const second = await runBackup(deps, true);
      expect(second).toMatchObject({
        name: 'vc-backup-20260101-000001--00000000-laptop-aa00000000.vcb',
      });
      expect(second.error).toBeUndefined();
      expect(requests.filter((r) => !r.startsWith('PROPFIND /webdav/'))).toEqual([
        'PUT /webdav/B/vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
        'GET /webdav/B/vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
        'PUT /webdav/B/vc-backup-20260101-000001--00000000-laptop-aa00000000.vcb',
        'GET /webdav/B/vc-backup-20260101-000001--00000000-laptop-aa00000000.vcb',
      ]);
      expect(requests.filter((r) => r.startsWith('PROPFIND /webdav/B'))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a verified backup when deleting an old copy fails', async () => {
    const t = target();
    t.get = async (name) => t.files.get(name) ?? new Uint8Array();
    t.delete = async () => {
      throw new Error('Delete failed (HTTP 403)');
    };
    const { deps, content } = setup({ interval: 'daily', keep: 1 }, t);
    await runBackup(deps);
    content.css = 'changed';
    const latest = await runBackup(deps);
    expect(latest).toMatchObject({
      name: 'vc-backup-20260101-000001--00000000-laptop-aa00000000.vcb',
      at: Date.UTC(2026, 0, 1, 0, 0, 1),
      error: 'Retention failed: Delete failed (HTTP 403)',
    });
    expect((await runBackup(deps)).skipped).toBe(true);
    expect([...t.files.keys()]).toEqual([
      'vc-backup-20260101-000000--00000000-laptop-aa00000000.vcb',
      latest.name,
    ]);
  });

  it('reports a Firefox OxiCloud port error even if the backup would be unchanged', async () => {
    const { storage, deps } = setup(
      {
        interval: 'daily',
        target: 'oxicloud',
        oxicloud: { server: 'http://localhost:8080', user: 'me', password: 'fixture-pw' },
      },
      target(),
    );
    const first = await runBackup(deps);
    expect(first.hash).toEqual(expect.any(String));
    expect(first.error).toBeUndefined();
    vi.resetModules();
    vi.stubEnv('FIREFOX', 'true');
    try {
      const { runBackup: runInFirefox } = await import('../src/background/backup/scheduler');
      const status = await runInFirefox(deps);
      expect(status.error).toMatch(/Firefox.*OxiCloud.*80.*443/);
      expect(storage.data[STATUS_KEY]).toEqual(status);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('keeps the last good status and reports the error when the target fails', async () => {
    const t: BackupTarget = {
      put: async () => {
        throw new Error('disk full');
      },
    };
    const { storage, deps } = setup({ interval: 'daily' }, t);
    storage.data[STATUS_KEY] = { at: 5, name: 'old.vcb', hash: 'x' };
    const s = await runBackup(deps);
    expect(s).toMatchObject({ at: 5, name: 'old.vcb', error: 'disk full' });
  });

  it.each(['upload', 'readback'])(
    'retries a failed %s even when the previous backup has matching content',
    async (phase) => {
      const t = target();
      let fail = false;
      const put = t.put;
      t.put = async (n, b) => {
        if (fail && phase === 'upload') throw new Error('Upload failed');
        await put(n, b);
      };
      const { deps } = setup(
        { interval: 'daily' },
        {
          ...t,
          get: async (n) => (fail ? new Uint8Array() : (t.files.get(n) ?? new Uint8Array())),
        },
      );
      const good = await runBackup(deps);
      fail = true;
      const failed = await runBackup(deps, true);
      expect(failed).toMatchObject({ name: good.name, at: good.at, hash: good.hash });
      expect(failed.error).toMatch(phase === 'upload' ? /Upload failed/ : /did not match/);
      fail = false;
      const retried = await runBackup(deps);
      expect(retried.error).toBeUndefined();
      expect(retried.name).toBe('vc-backup-20260101-000002--00000000-laptop-aa00000000.vcb');
    },
  );

  it('retries an upload whose error text looks like a retention warning', async () => {
    const t = target();
    let fail = false;
    const put = t.put;
    t.put = async (n, b) => {
      if (fail) throw new Error('Retention failed: quota exceeded');
      await put(n, b);
    };
    const { deps } = setup({ interval: 'daily' }, t);
    const good = await runBackup(deps);
    fail = true;
    const failed = await runBackup(deps, true);
    expect(failed).toMatchObject({ name: good.name, hash: good.hash });
    expect(failed.error).toContain('Retention failed: quota exceeded');
    expect(failed.error?.startsWith('Retention failed: ')).toBe(false);
    fail = false;
    const retried = await runBackup(deps);
    expect(retried.skipped).toBeUndefined();
    expect(retried.error).toBeUndefined();
    expect(retried.name).toBe('vc-backup-20260101-000002--00000000-laptop-aa00000000.vcb');
  });
});

describe('run attribution', () => {
  const second = (n: number) => `vc-backup-20260101-00000${n}--00000000-laptop-aa00000000.vcb`;
  /** A target whose listing waits, inside one fixed second. */
  function held() {
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const t = target();
    let listings = 0;
    const full: BackupTarget & { files: Map<string, Uint8Array> } = {
      ...t,
      get: async (n) => t.files.get(n) ?? new Uint8Array(),
      list: async () => {
        if (++listings === 1) {
          reached.resolve();
          await resume.promise;
        }
        return [...t.files.keys()];
      },
    };
    const s = setup({ interval: 'daily', keep: 7 }, full, { css: 'a{color:red}' });
    s.deps.now = () => new Date(Date.UTC(2026, 0, 1));
    return { ...s, t: full, reached: reached.promise, resume: resume.resolve };
  }

  it('records the verified backup before cleanup, and runs a forced backup after it', async () => {
    const { deps, storage, content, t, reached, resume } = held();
    const alarm = runBackup(deps);
    await reached;
    const committed = storage.data[STATUS_KEY];
    content.css = 'a{color:blue}';
    const manual = runBackup(deps, true);
    await new Promise((r) => setTimeout(r, 20));
    const whileHeld = [...t.files.keys()];
    resume();
    const [a, b] = await Promise.all([alarm, manual]);
    expect(committed).toEqual({ ...a, cleanup: 'pending' });
    expect(whileHeld).toEqual([second(0)]);
    expect([a.name, b.name]).toEqual([second(0), second(1)]);
    expect(storage.data[STATUS_KEY]).toEqual(b);
    const css = async (n = '') => decode(t.files.get(n) as Uint8Array, '');
    expect(await css(a.name)).toMatchObject({ customCss: 'a{color:red}' });
    expect(await css(b.name)).toMatchObject({ customCss: 'a{color:blue}' });
    // Going back to A's content is a change again, so it must not be skipped.
    content.css = 'a{color:red}';
    const again = await runBackup(deps);
    expect(again.skipped).toBeUndefined();
    expect(await css(again.name)).toMatchObject({ customCss: 'a{color:red}' });
    expect(selectToDelete([...t.files.keys()], 1).sort()).toEqual([second(0), second(1)]);
  });

  it('an alarm waiting behind a forced backup of the same data skips', async () => {
    const { deps, reached, resume, t } = held();
    const manual = runBackup(deps, true);
    await reached;
    const alarm = runBackup(deps);
    resume();
    expect((await manual).skipped).toBeUndefined();
    expect((await alarm).skipped).toBe(true);
    expect(t.files.size).toBe(1);
  });

  it('a stalled cleanup warns on its own run, frees the queue and deletes nothing late', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { deps, storage, content, t, reached, resume } = held();
      storage.data[CONFIG_KEY] = { interval: 'daily', keep: 1 };
      t.files.set('vc-backup-20250101-000000-laptop-aa00000000.vcb', new Uint8Array());
      const del = vi.fn();
      t.delete = del;
      const first = runBackup(deps);
      await reached;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const stalled = await first;
      expect(stalled).toMatchObject({
        name: second(0),
        error: 'Retention failed: The server did not finish in time',
      });
      expect(storage.data[STATUS_KEY]).toEqual(stalled);
      content.css = 'b';
      t.list = undefined;
      const next = await runBackup(deps);
      resume();
      await vi.advanceTimersByTimeAsync(1);
      expect(next.error).toBeUndefined();
      expect(storage.data[STATUS_KEY]).toEqual(next);
      expect(del).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stalled upload fails its run only, and its late bytes never touch the last good file', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const t = target();
      const { deps, content, storage } = setup({ interval: 'daily' }, t);
      deps.now = () => new Date(Date.UTC(2026, 0, 1));
      const good = await runBackup(deps);
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const put = t.put;
      t.put = async (n, b) => {
        reached.resolve();
        await resume.promise;
        await put(n, b);
      };
      content.css = 'late';
      const stuck = runBackup(deps);
      await reached.promise;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(await stuck).toMatchObject({
        name: good.name,
        hash: good.hash,
        error: 'The server did not finish in time',
      });
      t.put = put;
      content.css = 'next';
      const next = await runBackup(deps);
      resume.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect([good.name, next.name]).toEqual([second(0), second(2)]);
      expect(storage.data[STATUS_KEY]).toEqual(next);
      expect(await decode(t.files.get(second(2)) as Uint8Array, '')).toMatchObject({
        customCss: 'next',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a restarted worker in the same second leaves the last good file and status alone', async () => {
    const t = target();
    const full = { ...t, get: async (n: string) => t.files.get(n) ?? new Uint8Array() };
    const { deps, storage, content } = setup({ interval: 'daily' }, full);
    deps.now = () => new Date(Date.UTC(2026, 0, 1));
    const good = await runBackup(deps);
    const kept = t.files.get(good.name ?? '');
    content.css = 'b';
    // A new storage object stands in for a new worker's empty memory.
    const reborn = { ...deps, storage: { get: storage.get, set: storage.set } };
    full.put = async (n, b) => {
      await t.put(n, b.slice(0, 3)); // Interrupted: truncated bytes land on the server.
    };
    const failed = await runBackup(reborn, true);
    expect(failed).toMatchObject({ name: good.name, hash: good.hash });
    expect(failed.error).toMatch(/did not match/);
    expect(t.files.get(good.name ?? '')).toBe(kept);
  });

  it('a verified backup is recorded even when the worker dies during cleanup', async () => {
    const { deps, storage, reached, t } = held();
    void runBackup(deps);
    await reached; // Never resumed: the old worker is gone.
    const reborn = { ...deps, storage: { get: storage.get, set: storage.set } };
    expect(storage.data[STATUS_KEY]).toMatchObject({ name: second(0), cleanup: 'pending' });
    // The unfinished cleanup is not a clean skip: the next run backs up and cleans again.
    const next = await runBackup(reborn);
    expect(next.skipped).toBeUndefined();
    expect(next.cleanup).toBeUndefined();
    expect([...t.files.keys()]).toEqual([second(0), second(1)]);
  });

  it('never prunes the copy it just verified when the clock moved back', async () => {
    const t = target();
    const { deps } = setup({ interval: 'daily', keep: 1 }, t);
    const future = 'vc-backup-20300101-000000-laptop-aa00000000.vcb';
    t.files.set(future, new Uint8Array());
    const s = await runBackup(deps);
    expect([...t.files.keys()]).toEqual([future, s.name]);
  });

  it('a failed status write does not block later runs or start cleanup', async () => {
    const t = target();
    const { deps, storage } = setup({ interval: 'daily' }, t);
    const list = vi.fn(async () => []);
    t.list = list;
    const set = storage.set;
    storage.set = async () => {
      throw new Error('quota');
    };
    await expect(runBackup(deps)).rejects.toThrow('quota');
    expect(list).not.toHaveBeenCalled();
    storage.set = set;
    expect((await runBackup(deps)).error).toBeUndefined();
  });
});

describe('parseConfig', () => {
  it('falls back to safe defaults', () => {
    expect(parseConfig({ interval: 'hourly', keep: 9999, passphrase: 5 })).toMatchObject({
      interval: 'off',
      target: 'downloads',
      keep: 7,
      passphrase: '',
    });
    expect(parseConfig({ interval: 'weekly', keep: 3.7 })).toMatchObject({
      interval: 'weekly',
      keep: 3,
    });
  });
});

describe('remote config', () => {
  it('accepts only http(s) server URLs and derives the origin to request', () => {
    const c = parseConfig({
      target: 'webdav',
      webdav: { url: 'javascript:alert(1)', user: ' me ', password: 'p' },
      s3: { endpoint: 'ftp://x', bucket: 'b' },
    });
    expect(c.target).toBe('webdav');
    expect(c.webdav).toEqual({ url: '', user: 'me', password: 'p' });
    expect(c.s3.endpoint).toBe('');
    expect(originPattern('https://cloud.example.com:8443/remote.php/dav')).toBe(
      'https://cloud.example.com:8443/*',
    );
    expect(originPattern('nonsense')).toBeNull();
  });

  it('runs against the target chosen in the config', async () => {
    const used: string[] = [];
    const t: BackupTarget = { put: async (n) => void used.push(n) };
    const { deps } = setup({ interval: 'daily', target: 's3' }, t);
    const seen: string[] = [];
    await runBackup({
      ...deps,
      target: (cfg) => {
        seen.push(cfg.target);
        return t;
      },
    });
    expect(seen).toEqual(['s3']);
    expect(used).toHaveLength(1);
  });
});

describe('dropbox config', () => {
  it('keeps trimmed app key and token, and selects the dropbox target', () => {
    const c = parseConfig({
      target: 'dropbox',
      dropbox: { appKey: ' k ', refreshToken: 'rt', extra: 1 },
    });
    expect(c.target).toBe('dropbox');
    expect(c.dropbox).toEqual({ appKey: 'k', refreshToken: 'rt' });
  });
});

describe('oxicloud config', () => {
  const oxicloud = {
    server: 'https://oxi.example/files/a9752e33-10df-4488-8ece-88643d64f950',
    user: ' me ',
    password: ' app-pw\n',
    folder: '',
  };

  it('keeps only the server from a pasted web link and fills in the default folder', () => {
    expect(parseConfig({ target: 'oxicloud', oxicloud }).oxicloud).toEqual({
      server: 'https://oxi.example',
      user: 'me',
      password: 'app-pw',
      folder: 'Vertically Challenged Backups',
    });
    expect(parseConfig({ oxicloud: { server: 'http://oxi.example' } }).oxicloud.server).toBe('');
  });

  it.each(['downloads', 'webdav', 's3', 'dropbox'])(
    'migrates a legacy %s config without losing any saved settings',
    (target) => {
      const old = {
        interval: 'daily',
        target,
        webdav: { url: 'https://nc.example/remote.php/dav/files/me/B', user: 'me', password: 'pw' },
        s3: {
          endpoint: 'https://s3.example',
          region: 'eu',
          bucket: 'b',
          prefix: 'p',
          accessKey: 'a',
          secretKey: 's',
        },
        dropbox: { appKey: 'k', refreshToken: 't' },
        passphrase: 'pp',
        keep: 14,
      };
      expect(parseConfig(old)).toEqual({ ...old, version: 1, oxicloud: DEFAULT_CONFIG.oxicloud });
    },
  );

  it('round-trips a migrated local OxiCloud preview config in the current flat format', () => {
    const saved = parseConfig({
      target: 'oxicloud',
      interval: 'weekly',
      oxicloud: {
        ...oxicloud,
        server: 'https://oxi.example:8443/files/folder',
        folder: 'Documents/Backups',
      },
      passphrase: ' exact passphrase ',
      keep: 30,
    });
    expect(saved).toMatchObject({
      version: 1,
      target: 'oxicloud',
      interval: 'weekly',
      oxicloud: {
        server: 'https://oxi.example:8443',
        user: 'me',
        password: 'app-pw',
        folder: 'Documents/Backups',
      },
      passphrase: ' exact passphrase ',
      keep: 30,
    });
    expect(parseConfig(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });

  it('asks only for that server, and only once the login is complete', () => {
    const cfg = parseConfig({ target: 'oxicloud', oxicloud });
    expect(requiredAccess(cfg)).toEqual({ origins: ['https://oxi.example/*'] });
    expect(() => requiredAccess(parseConfig({ target: 'oxicloud' }))).toThrow(/valid http/);
    expect(() => requiredAccess({ ...cfg, oxicloud: { ...cfg.oxicloud, password: '' } })).toThrow(
      /app password/,
    );
  });

  it('rejects invalid OxiCloud addresses and routes before prompting for access', () => {
    const cfg = parseConfig({ target: 'oxicloud', oxicloud });
    for (const server of ['https://me:pw@oxi.example', 'https://*.example', 'http://oxi.example']) {
      expect(() => requiredAccess({ ...cfg, oxicloud: { ...cfg.oxicloud, server } })).toThrow();
      expect(parseConfig({ oxicloud: { server } }).oxicloud.server).toBe('');
    }
    expect(() =>
      requiredAccess({ ...cfg, oxicloud: { ...cfg.oxicloud, folder: '@drive/Team' } }),
    ).toThrow(/personal drive/);
  });

  it('treats each user as a separate destination, without secrets', () => {
    const a = parseConfig({ target: 'oxicloud', oxicloud });
    const b = parseConfig({ target: 'oxicloud', oxicloud: { ...oxicloud, user: 'you' } });
    expect(targetKey(a)).not.toBe(targetKey(b));
    expect(targetKey(a)).not.toContain('app-pw');
  });
});

describe('hardening', () => {
  it('never selects names that are not plain backup file names', () => {
    const evil = [
      'vc-backup-20260101-000000/../../x.vcb',
      'vc-backup-20260101-000000-a/b.vcb',
      'vc-backup-20260101-000001..vcb',
    ];
    expect(
      selectToDelete(
        [...evil, 'vc-backup-20260101-000002.vcb', 'vc-backup-20260101-000003.vcb'],
        1,
      ),
    ).toEqual(['vc-backup-20260101-000002.vcb']);
  });
});

describe('prepareSave', () => {
  const oxicloud = { server: 'https://oxi.example', user: 'me', password: 'app-pw' };
  it('lets a schedule be turned off without asking for remote access again', () => {
    for (const target of ['webdav', 'oxicloud', 's3', 'dropbox']) {
      const { config, access } = prepareSave({ ...DEFAULT_CONFIG, target } as never, '', false);
      expect(config).toMatchObject({ target, interval: 'off' });
      expect(access).toBeUndefined();
    }
  });

  it('still asks when enabling a schedule or backing up now', () => {
    const cfg = parseConfig({ target: 'oxicloud', oxicloud });
    expect(prepareSave({ ...cfg, interval: 'daily' }, '', false).access).toEqual({
      origins: ['https://oxi.example/*'],
    });
    expect(prepareSave(cfg, 'pw', true)).toMatchObject({
      access: { origins: ['https://oxi.example/*'] },
      config: { passphrase: 'pw' },
    });
  });

  it('validates the same normalized config it saves', () => {
    const cfg = parseConfig({ target: 'oxicloud', oxicloud, interval: 'daily' });
    for (const oxi of [{ user: '   ' }, { password: ' \n' }]) {
      expect(() =>
        prepareSave({ ...cfg, oxicloud: { ...cfg.oxicloud, ...oxi } }, '', false),
      ).toThrow(/username and app password/);
    }
  });
});

describe('audit regressions', () => {
  it('asks for the Downloads permission even when the schedule is off', () => {
    expect(requiredAccess(parseConfig({}))).toEqual({ permissions: ['downloads'] });
  });

  it('refuses incomplete remote settings before asking for access', () => {
    expect(() => requiredAccess(parseConfig({ target: 'webdav' }))).toThrow(/valid http/);
    expect(() =>
      requiredAccess(parseConfig({ target: 'webdav', webdav: { url: 'https://a.example/d' } })),
    ).toThrow(/user and password/);
    expect(() => requiredAccess(parseConfig({ target: 'dropbox' }))).toThrow(/Connect Dropbox/);
  });

  it('makes the first backup to a new target even when the data is unchanged', async () => {
    const a = target();
    const b = target();
    const { storage, deps } = setup({ interval: 'daily', target: 'downloads' }, a);
    await runBackup(deps);
    storage.data[CONFIG_KEY] = {
      interval: 'daily',
      target: 's3',
      s3: { endpoint: 'https://s3.example', bucket: 'b' },
    };
    const s = await runBackup({ ...deps, target: () => b });
    expect(s.skipped).toBeUndefined();
    expect(b.files.size).toBe(1);
    expect(s.to).toBe(targetKey(parseConfig(storage.data[CONFIG_KEY])));
  });

  it("keeps each device's newest copies instead of one shared count", () => {
    const mk = (s: number, dev: string) => backupName(new Date(Date.UTC(2026, 0, 1, 0, 0, s)), dev);
    const names = [mk(1, 'busy'), mk(2, 'busy'), mk(3, 'busy'), mk(4, 'busy'), mk(0, 'quiet')];
    expect(selectToDelete(names, 2).sort()).toEqual([mk(1, 'busy'), mk(2, 'busy')].sort());
  });
});

describe('makeTarget', () => {
  it('maps every configured kind to its own target, never silently to Downloads', () => {
    const local: BackupTarget = { put: async () => {} };
    const pick = (target: string) =>
      makeTarget(
        parseConfig({
          target,
          oxicloud: { server: 'https://oxi.example', user: 'me', password: 'pw' },
        }),
        () => local,
      );
    expect(pick('downloads')).toBe(local);
    for (const kind of ['webdav', 'oxicloud', 's3', 'dropbox']) {
      const t = pick(kind);
      expect(t).not.toBe(local);
      expect(typeof t.list).toBe('function');
    }
  });
});

describe('backupHealth', () => {
  const DAY = 86_400_000;
  const daily = parseConfig({ interval: 'daily' });
  it('is off when no schedule is set', () => {
    expect(backupHealth(parseConfig({}), { error: 'x' }, 0)).toBe('off');
  });
  it('flags a failed last run', () => {
    expect(backupHealth(daily, { at: 1, error: 'disk full' }, 2)).toBe('failed');
  });
  it('gives a fresh schedule time, then flags a silent one after 2.5 intervals', () => {
    expect(backupHealth(daily, {}, 10 * DAY)).toBe('ok');
    expect(backupHealth(daily, { checkedAt: 0 }, 2 * DAY)).toBe('ok');
    expect(backupHealth(daily, { checkedAt: 0 }, 3 * DAY)).toBe('stale');
  });
  it('counts unchanged-data skips as healthy', async () => {
    const t = target();
    const { storage, deps } = setup({ interval: 'daily' }, t);
    await runBackup(deps);
    const s = await runBackup(deps);
    expect(s.skipped).toBe(true);
    expect(s.checkedAt).toBeGreaterThan(s.at ?? 0);
    expect((storage.data[STATUS_KEY] as { checkedAt: number }).checkedAt).toBe(s.checkedAt);
  });
});

describe('server addresses', () => {
  it('allows http:// only on private networks', () => {
    for (const u of [
      'http://localhost:8080',
      'http://192.168.1.5/dav',
      'http://10.0.0.2',
      'http://172.20.1.1',
      'http://nas.local/x',
      'http://nas/x',
      'http://[::1]/x',
    ])
      expect(parseConfig({ target: 'webdav', webdav: { url: u } }).webdav.url, u).toBe(u);
    for (const u of [
      'http://example.com/dav',
      'http://172.32.0.1',
      'http://8.8.8.8',
      'http://192.169.1.1',
      'ftp://x',
      'https-not://x',
    ])
      expect(parseConfig({ target: 'webdav', webdav: { url: u } }).webdav.url, u).toBe('');
    expect(parseConfig({ webdav: { url: 'https://cloud.example.com/dav' } }).webdav.url).toBe(
      'https://cloud.example.com/dav',
    );
  });
});

describe('upload verification', () => {
  it('accepts an upload that reads back identically', async () => {
    const files = new Map<string, Uint8Array>();
    const ok: BackupTarget = {
      put: async (n, b) => void files.set(n, b),
      get: async (n) => files.get(n) as Uint8Array,
    };
    const { deps } = setup({ interval: 'daily' }, ok);
    expect((await runBackup(deps)).error).toBeUndefined();
  });

  it('fails the run when the server returns different bytes', async () => {
    const bad: BackupTarget = {
      put: async () => {},
      get: async () => new Uint8Array([1, 2, 3]),
    };
    const { deps } = setup({ interval: 'daily' }, bad);
    const s = await runBackup(deps);
    expect(s.error).toMatch(/did not match/);
    expect(s.hash).toBeUndefined();
  });
});

describe('davUrl', () => {
  it('rewrites a Nextcloud web-UI folder link to its WebDAV URL', () => {
    expect(
      parseConfig({
        target: 'webdav',
        webdav: {
          url: 'https://nc.example.com/apps/files/files/171?dir=/My%20Backups',
          user: 'me',
          password: ' pw\n',
        },
      }).webdav,
    ).toMatchObject({
      url: 'https://nc.example.com/remote.php/dav/files/me/My%20Backups',
      password: 'pw',
    });
  });
});

describe('audit fixes', () => {
  it('backs up again when encryption is switched on, even with unchanged data', async () => {
    const t = target();
    const { storage, deps } = setup({ interval: 'daily', target: 'downloads' }, t);
    await runBackup(deps);
    storage.data[CONFIG_KEY] = { interval: 'daily', target: 'downloads', passphrase: 'secret' };
    const s = await runBackup(deps);
    expect(s.skipped).toBeUndefined();
    expect(t.files.size).toBe(2);
  });

  it.each([
    ['a stable id', 'Old name-abcde12345', 'New name-abcde12345'],
    ['a legacy display name', 'laptop', 'laptop'],
    ['no device', '', ''],
  ])('groups old and per-attempt names with %s', (_, before, after) => {
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const names = [
      backupName(at(1), before),
      backupName(at(2), after, 'ffffffff'),
      backupName(at(3), before),
      backupName(at(4), after, '00000000'),
      backupName(at(9), 'elsewhere', '11111111'),
    ];
    expect(names.every((n) => BACKUP_FILE.test(n))).toBe(true);
    expect([...names].sort()).toEqual(names);
    expect(selectToDelete(names, 2).sort()).toEqual(names.slice(0, 2));
    // A device name can never look like an attempt, so the two kinds stay distinct.
    expect(backupName(at(1), '--ffffffff-laptop')).toBe(backupName(at(1), 'ffffffff-laptop'));
  });

  it('prunes a renamed device by its id', () => {
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const old = backupName(at(1), 'Old name-abcde12345');
    const fresh = backupName(at(2), 'New name-abcde12345');
    expect(selectToDelete([old, fresh], 1)).toEqual([old]);
  });
});
