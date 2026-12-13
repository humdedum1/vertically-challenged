import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadsTarget } from '../src/background/backup/downloads';
import { type BackupStatus, CONFIG_KEY, runBackup } from '../src/background/backup/scheduler';
import { decode } from '../src/backup/codec';
import { dropboxTarget } from '../src/backup/dropbox';
import {
  type BackupTarget,
  oxicloudTarget,
  s3Target,
  sameOriginFetch,
  webdavTarget,
} from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';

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

function setup(t: BackupTarget) {
  const data: Record<string, unknown> = {
    [CONFIG_KEY]: { interval: 'daily', keep: 1 },
  };
  const content = { css: 'first' };
  const deps = {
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('expired runs', () => {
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
    const calls = [t.put(name, bytes, stop.signal), t.get?.(name, stop.signal)];
    // Every rejection is handled before the abort, so none can surface as unhandled.
    const settled = Promise.allSettled(calls);
    stop.abort(abort);
    for (const r of await settled)
      expect(r).toMatchObject({ status: 'rejected', reason: { message: 'late' } });
    expect(f).not.toHaveBeenCalled();
  });

  it('Dropbox: the request waiting for a token', async () => {
    const token = () => Response.json({ access_token: 't' });
    const c = { appKey: 'k', refreshToken: 'r' };
    for (const call of [
      (t: BackupTarget, s: AbortSignal) => t.put(name, bytes, s),
      (t: BackupTarget, s: AbortSignal) => t.get?.(name, s),
    ])
      expect(await requests(1, token, async (f, s) => call(dropboxTarget(c, f), s))).toEqual([
        'POST /oauth2/token',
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

  const s3 = {
    endpoint: 'https://s3.us-east-1.amazonaws.com',
    region: 'x',
    bucket: 'backups',
    prefix: '',
    accessKey: 'a',
    secretKey: 's',
  };
  it.each([
    ['WebDAV', (f: typeof fetch) => webdavTarget(dav, f)],
    ['S3', (f: typeof fetch) => s3Target(s3, f)],
  ])('%s: a listing whose redirect probe stalls', async (_, target) => {
    const stop = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(stop.signal);
    const seen: (string | undefined)[] = [];
    const probing = Promise.withResolvers<void>();
    const f = async (_url: string | URL | Request, init: RequestInit = {}) => {
      seen.push(init.method);
      if (init.method !== 'HEAD')
        return Object.defineProperty(new Response(null), 'type', { value: 'opaqueredirect' });
      probing.resolve();
      // Like fetch, this settles only when the request's own signal aborts.
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    };
    const rejected = expect(target(f).list?.()).rejects.toThrow('late');
    await probing.promise;
    stop.abort(abort);
    await rejected;
    expect(seen).toHaveLength(2);
  });

  const opaque = () =>
    Object.defineProperty(new Response(null), 'type', { value: 'opaqueredirect' });
  const listing = 'https://dav.invalid/B/';
  const redirected = (f: typeof fetch, signal: AbortSignal) =>
    sameOriginFetch(f, { server: 'Server', hint: '' })(listing, { method: 'PROPFIND', signal });

  it('redirect: no probe after the first request', async () => {
    expect(await requests(1, opaque, redirected)).toEqual(['PROPFIND /B/']);
  });

  it('redirect: a late probe that was not redirected reports the deadline', async () => {
    const respond = (_: string, init: RequestInit) =>
      init.method === 'HEAD' ? new Response(null) : opaque();
    expect(await requests(2, respond, redirected)).toEqual(['PROPFIND /B/', 'HEAD /B/']);
  });

  it('redirect: a late cross-origin probe reports the deadline before checking the destination', async () => {
    const respond = (_: string, init: RequestInit) =>
      init.method === 'HEAD'
        ? Object.defineProperties(new Response(null, { status: 401 }), {
            redirected: { value: true },
            url: { value: 'https://other.invalid/B/' },
          })
        : opaque();
    expect(await requests(2, respond, redirected)).toEqual(['PROPFIND /B/', 'HEAD /B/']);
  });

  it('redirect: no replay after the probe', async () => {
    const stop = new AbortController();
    const seen: (string | undefined)[] = [];
    const f = async (_url: string | URL | Request, init: RequestInit = {}) => {
      seen.push(init.method);
      if (init.method !== 'HEAD') return opaque();
      // `status` is read after the probe's own abort check, so only the replay's check is left.
      return Object.defineProperties(new Response(null), {
        redirected: { value: true },
        url: { value: `${listing}new` },
        status: {
          get: () => {
            stop.abort(abort);
            return 401;
          },
        },
      });
    };
    await expect(redirected(f, stop.signal)).rejects.toThrow('late');
    expect(seen).toEqual(['PROPFIND', 'HEAD']);
  });

  it('Downloads: the download after its permission check', async () => {
    const stop = new AbortController();
    const put = downloadsTarget().put(name, bytes, stop.signal);
    stop.abort(abort);
    await expect(put).rejects.toThrow('late');
    expect(browserApi.downloads.download).not.toHaveBeenCalled();
  });
});
