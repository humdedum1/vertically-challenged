import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadsTarget } from '../src/background/backup/downloads';
import { type BackupStatus, CONFIG_KEY, runBackup } from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { dropboxTarget } from '../src/backup/dropbox';
import { buildFullBackup } from '../src/backup/snapshot';
import { type BackupTarget, oxicloudTarget, s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { uploadSession } from './backup-uploads';

const browserApi = vi.hoisted(() => ({
  permissions: { contains: vi.fn() },
  downloads: { download: vi.fn() },
}));
vi.mock('wxt/browser', () => ({ browser: browserApi }));

const LIMIT = 10 * 60_000;
const name = 'vc-backup-20250101-000000-laptop-aa00000000.vcb';
const dav = { url: 'https://dav.invalid/B', user: 'u', password: 'fixture' };
const multi = (rows: string) =>
  new Response(`<multistatus xmlns="DAV:">${rows}</multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  });
const row = (href: string, props: string) =>
  `<response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
const proof = (n: string) => multi(row(`/B/${n}`, '<resourcetype/><getetag>"1"</getetag>'));

/** `own`: what this browser session uploaded (only that can be deleted). */
function setup(t: BackupTarget, keep = 1, own: Iterable<[string, Uint8Array]> = []) {
  const data: Record<string, unknown> = {
    [CONFIG_KEY]: { interval: 'daily', keep },
  };
  const content = { css: 'first' };
  const deps = {
    session: uploadSession({}, own),
    storage: {
      get: async (k: string) => ({ [k]: data[k] }),
      set: async (v: Record<string, unknown>) => void Object.assign(data, v),
    },
    target: () => t,
    version: '1.0.0',
    device: async () => 'laptop-aa00000000',
    now: () => new Date('2026-01-01T00:00:00Z'),
    collect: async () => ({
      settings: DEFAULT_SETTINGS,
      themes: [],
      layouts: [],
      sessions: [],
      customCss: content.css,
    }),
  };
  return { deps, content };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  browserApi.permissions.contains.mockResolvedValue(true);
  browserApi.downloads.download.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('expired runs', () => {
  it('sends no DELETE after its proof missed the cleanup deadline', async () => {
    const parts = {
      settings: DEFAULT_SETTINGS,
      themes: [],
      layouts: [],
      sessions: [],
      customCss: 'old',
    };
    const old = await encode(buildFullBackup(parts, '1.0.0', new Date(0)));
    const files = new Map<string, BodyInit>([[name, old as BodyInit]]);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const methods: string[] = [];
    const t = webdavTarget(dav, async (url, init) => {
      const n = new URL(String(url)).pathname.split('/').at(-1) ?? '';
      methods.push(init?.method ?? '');
      if (init?.method === 'PUT') files.set(n, init.body as BodyInit);
      if (init?.method === 'GET') return new Response(files.get(n), { headers: { ETag: '"1"' } });
      if (init?.method !== 'PROPFIND') return new Response(null, { status: 204 });
      if (new Headers(init.headers).get('Depth') === '1')
        return multi(
          row('/B/', '<resourcetype><collection/></resourcetype>') +
            [...files.keys()].map((f) => row(`/B/${f}`, '<resourcetype/>')).join(''),
        );
      reached.resolve();
      await resume.promise;
      return proof(n);
    });
    const { deps } = setup(t, 1, [[name, old]]);
    const run = runBackup(deps);
    await reached.promise;
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect((await run).error).toBe('Retention failed: The server did not finish in time');
    resume.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(methods).not.toContain('DELETE');
  });

  it('starts no readback after its PUT missed the upload deadline', async () => {
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const get = vi.fn(async () => new Uint8Array());
    const { deps } = setup({
      put: async () => {
        reached.resolve();
        await resume.promise;
      },
      get,
    });
    const run = runBackup(deps);
    await reached.promise;
    await vi.advanceTimersByTimeAsync(LIMIT);
    expect((await run).error).toBe('The server did not finish in time');
    resume.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['laptop', '', 'desk-abcde12345'])(
    'a late PUT of a dead worker (%j) cannot replace the verified file',
    async (device) => {
      const files = new Map<string, Uint8Array>();
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const { deps, content } = setup({
        put: async (n, b) => {
          reached.resolve();
          await resume.promise;
          files.set(n, b);
        },
      });
      deps.device = async () => device;
      void runBackup(deps);
      await reached.promise;
      content.css = 'second';
      const next: BackupStatus = await runBackup({
        ...deps,
        storage: { ...deps.storage },
        target: () => ({
          put: async (n, b) => void files.set(n, b),
          get: async (n) => files.get(n) as Uint8Array,
        }),
      });
      resume.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(files.size).toBe(2);
      expect(await decode(files.get(next.name ?? '') as Uint8Array, '')).toMatchObject({
        customCss: 'second',
      });
    },
  );
});

describe('targets send nothing after the deadline aborts them', () => {
  const bytes = new Uint8Array([1]);
  const abort = new Error('late');

  /** Aborts while request number `at` is being answered; returns what was requested. */
  async function requests(
    at: number,
    respond: (url: string, init: RequestInit) => Response,
    run: (f: typeof fetch, signal: AbortSignal) => Promise<unknown>,
  ) {
    const seen: string[] = [];
    const stop = new AbortController();
    const f = async (url: string | URL | Request, init: RequestInit = {}) => {
      expect(init.signal).toBe(stop.signal);
      seen.push(`${init.method} ${new URL(String(url)).pathname}`);
      const res = respond(String(url), init);
      if (seen.length === at) stop.abort(abort);
      return res;
    };
    await expect(run(f, stop.signal)).rejects.toThrow('late');
    return seen;
  }

  it('WebDAV: MKCOL and retry', async () => {
    const missing = () => new Response(null, { status: 409 });
    const put = (f: typeof fetch, s: AbortSignal) => webdavTarget(dav, f).put(name, bytes, s);
    expect(await requests(1, missing, put)).toEqual([`PUT /B/${name}`]);
    expect(await requests(2, missing, put)).toEqual([`PUT /B/${name}`, 'MKCOL /B']);
  });

  it('WebDAV: DELETE after a valid proof', async () => {
    const del = async (f: typeof fetch, s: AbortSignal) =>
      webdavTarget(dav, f).delete?.(name, s, '"1"');
    expect(await requests(1, () => proof(name), del)).toEqual([`PROPFIND /B/${name}`]);
  });

  it('S3: the request being signed', async () => {
    const f = vi.fn();
    const t = s3Target(
      {
        endpoint: 'https://s3.us-east-1.amazonaws.com',
        region: 'x',
        bucket: 'backups',
        prefix: '',
        accessKey: 'a',
        secretKey: 's',
      },
      f,
    );
    const stop = new AbortController();
    const calls = [
      t.put(name, bytes, stop.signal),
      t.delete?.(name, stop.signal, '"1"'),
      t.read?.(name, stop.signal),
      t.get?.(name, stop.signal),
      t.list?.(stop.signal),
    ];
    // Every rejection is handled before the abort, so none can surface as unhandled.
    const settled = Promise.allSettled(calls);
    stop.abort(abort);
    for (const r of await settled)
      expect(r).toMatchObject({ status: 'rejected', reason: { message: 'late' } });
    expect(f).not.toHaveBeenCalled();
  });

  it('Dropbox: the request waiting for a token, and the next listing page', async () => {
    const token = () =>
      Response.json({ access_token: 't', entries: [], has_more: true, cursor: 'c' });
    const c = { appKey: 'k', refreshToken: 'r' };
    for (const call of [
      (t: BackupTarget, s: AbortSignal) => t.put(name, bytes, s),
      (t: BackupTarget, s: AbortSignal) => t.get?.(name, s),
      (t: BackupTarget, s: AbortSignal) => t.delete?.(name, s, 'rev'),
      (t: BackupTarget, s: AbortSignal) => t.list?.(s),
    ])
      expect(await requests(1, token, async (f, s) => call(dropboxTarget(c, f), s))).toEqual([
        'POST /oauth2/token',
      ]);
    expect(await requests(2, token, async (f, s) => dropboxTarget(c, f).list?.(s))).toEqual([
      'POST /oauth2/token',
      'POST /2/files/list_folder',
    ]);
  });

  it('OxiCloud: layout checks, and the upload after its permission check', async () => {
    const c = { server: 'https://oxi.invalid', user: 'u', password: 'fixture', folder: 'B' };
    const respond = (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (init.method === 'PUT') return new Response(null, { status: 201 });
      return multi(
        row(
          path,
          `<resourcetype><collection/></resourcetype><getetag>"root"</getetag><displayname>P</displayname>`,
        ),
      );
    };
    const put =
      (contains = async () => true) =>
      (f: typeof fetch, s: AbortSignal) => {
        vi.stubGlobal('fetch', f);
        return oxicloudTarget(c, contains).put(name, bytes, s);
      };
    const first = 'PROPFIND /webdav/@drive/';
    const second = 'PROPFIND /webdav/';
    expect(await requests(1, respond, put())).toEqual([first]);
    expect(await requests(2, respond, put())).toEqual([first, second]);
    const f = vi.fn();
    const stop = new AbortController();
    vi.stubGlobal('fetch', f);
    const contains = async () => {
      stop.abort(abort);
      return true;
    };
    await expect(oxicloudTarget(c, contains).put(name, bytes, stop.signal)).rejects.toThrow('late');
    expect(f).not.toHaveBeenCalled();
  });

  it('Downloads: the download after its permission check', async () => {
    const stop = new AbortController();
    const put = downloadsTarget().put(name, bytes, stop.signal);
    stop.abort(abort);
    await expect(put).rejects.toThrow('late');
    expect(browserApi.downloads.download).not.toHaveBeenCalled();
  });
});
