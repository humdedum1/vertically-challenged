// PR #47 review rounds 2-6, without automatic cleanup (item 73): the queue, restore through a
// redirected WebDAV folder, file names, and the stored status, including what earlier builds wrote.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BackupTarget,
  backupHealth,
  CONFIG_KEY,
  parseConfig,
  parseStatus,
  prepareSave,
  runBackup,
  STATUS_KEY,
} from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { BACKUP_FILE, backupName } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups, openRemoteBackup } from '../src/sidepanel/panels/settings/full-backup';

vi.mock('wxt/browser', () => ({
  browser: { permissions: { contains: async () => true, request: async () => true } },
}));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));

const origin = 'https://archive.invalid';
const dav = { url: `${origin}/backups`, user: 'fixture', password: 'fixture' };
const cfg = { interval: 'daily', target: 'webdav', webdav: dav, keep: 2 };
const label = 'desktop-aa12345678';
const date = (day: number) => new Date(Date.UTC(2026, 0, day));
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const payload = (day: number, css: string, passphrase = '') =>
  encode(buildFullBackup(parts(css), '1.3.0', date(day)), passphrase);
const row = (href: string, props = '<resourcetype/>') =>
  `<response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
const multi = (...rows: string[]) =>
  new Response(`<multistatus xmlns="DAV:">${rows.join('')}</multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  });
const redirectedTo = (response: Response, url: string) =>
  Object.defineProperties(response, { url: { value: url }, redirected: { value: true } });

function setup(target: (config: unknown) => BackupTarget, state: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { [CONFIG_KEY]: cfg, ...state };
  const input = { css: 'original', day: 1 };
  return {
    data,
    input,
    deps: {
      target,
      storage: {
        get: async (key: string) => ({ [key]: structuredClone(data[key]) }),
        set: async (values: Record<string, unknown>) =>
          void Object.assign(data, structuredClone(values)),
      },
      collect: async () => parts(input.css),
      version: '1.3.0',
      device: async () => label,
      now: () => date(input.day),
    },
  };
}
const memory = () => {
  const files = new Map<string, Uint8Array>();
  const target: BackupTarget = {
    put: async (name, bytes) => void files.set(name, bytes),
    get: async (name) => files.get(name) ?? new Uint8Array(),
  };
  return { files, target };
};

afterEach(() => vi.unstubAllGlobals());

describe('the run queue', () => {
  it('uses the destination, login and passphrase saved when a forced run was dispatched', async () => {
    const reached = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const uploads: { config: ReturnType<typeof parseConfig>; bytes: Uint8Array }[] = [];
    const { data, deps } = setup((config) => ({
      put: async (_name, bytes) => {
        uploads.push({ config: config as ReturnType<typeof parseConfig>, bytes });
        reached.resolve();
        await finish.promise;
      },
    }));
    const a = runBackup(deps, true);
    await reached.promise;
    const b = { ...dav, url: `${origin}/b`, password: 'login-b' };
    data[CONFIG_KEY] = { ...cfg, webdav: b, passphrase: 'phrase-b' };
    const queued = runBackup(deps, true);
    data[CONFIG_KEY] = {
      ...cfg,
      webdav: { ...b, url: `${origin}/c`, password: 'login-c' },
      passphrase: 'phrase-c',
    };
    finish.resolve();
    await a;
    const result = await queued;
    expect(uploads.map(({ config }) => config.webdav)).toEqual([dav, b]);
    expect(result.to).toBe(`enc:webdav:${b.url}`);
    expect(data[STATUS_KEY]).toEqual(result);
    await expect(decode(uploads[1]?.bytes ?? new Uint8Array(), 'phrase-b')).resolves.toMatchObject({
      customCss: 'original',
    });
  });

  it('a queued alarm does not upload after its schedule is switched off', async () => {
    const reached = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const destinations: string[] = [];
    let last: Uint8Array = new Uint8Array();
    const { data, input, deps } = setup((config) => ({
      put: async (_name, bytes) => {
        destinations.push((config as typeof cfg).webdav.url);
        reached.resolve();
        await finish.promise;
        last = bytes;
      },
      get: async () => last,
    }));
    const forced = runBackup(deps, true);
    await reached.promise;
    input.css = 'changed while the alarm is queued';
    const alarm = runBackup(deps);
    await new Promise<void>((resolve) => setImmediate(resolve));
    data[CONFIG_KEY] = { ...cfg, interval: 'off', webdav: { ...dav, url: `${origin}/other` } };
    finish.resolve();
    await forced;
    await alarm;
    expect(destinations).toEqual([dav.url]);
  });

  it('Back up now still runs with the schedule off', async () => {
    const { files, target } = memory();
    const { data, deps } = setup(() => target);
    data[CONFIG_KEY] = { ...cfg, interval: 'off' };
    expect((await runBackup(deps)).name).toBeUndefined();
    expect((await runBackup(deps, true)).error).toBeUndefined();
    expect(files.size).toBe(1);
  });
});

describe('restore through a redirected WebDAV folder', () => {
  it('lists a saved legacy alias whose server redirects to a canonical folder', async () => {
    const name = 'vc-backup-20260101-000000-desktop.vcb';
    const response = redirectedTo(
      multi(
        row('/canonical/', '<resourcetype><collection/></resourcetype>'),
        row(`/canonical/${name}`),
      ),
      `${origin}/canonical/`,
    );
    const requests: string[] = [];
    const target = webdavTarget(dav, async (url) => {
      requests.push(String(url));
      return response;
    });
    await expect(target.list?.()).resolves.toEqual([name]);
    expect(requests).toEqual([dav.url]);
  });

  it('lists and opens the same backup when only the folder URL redirects', async () => {
    const name = backupName(date(1), label);
    const bytes = await payload(1, 'same-origin folder alias');
    const calls: string[] = [];
    const target = webdavTarget({ ...dav, url: `${origin}/alias` }, async (url, init) => {
      const u = new URL(String(url));
      expect(u.origin).toBe(origin);
      calls.push(u.pathname);
      if (init?.method === 'PROPFIND')
        return redirectedTo(multi(row(`/canonical/${name}`)), `${origin}/canonical/`);
      return u.pathname === `/canonical/${name}`
        ? new Response(bytes as BodyInit)
        : new Response(null, { status: 404 });
    });
    const [candidate = ''] = (await target.list?.()) ?? [];
    expect(candidate).toBe(name);
    await expect(target.get?.(candidate)).resolves.toEqual(bytes);
    expect(calls).toEqual(['/alias', `/canonical/${name}`]);
  });

  it.each([
    { label: 'canonical backup', folder: 'canonical' },
    { label: 'canonical 404', folder: 'alias' },
    { label: 'canonical HTTP 200 sign-in page', folder: 'alias', invalid: '<html>Sign in</html>' },
    { label: 'truncated canonical encrypted header', folder: 'alias', invalid: 'VCBE' },
    { label: 'locked canonical backup', folder: 'canonical', passphrase: 'fixture' },
  ])(
    'opens a backup from a redirected listing with a $label',
    async ({ folder, invalid, passphrase }) => {
      const config = parseConfig({ target: 'webdav', webdav: { ...dav, url: `${origin}/alias` } });
      const name = backupName(date(1), label);
      const customCss = `/* saved under /${folder} */`;
      const bytes = await payload(1, customCss, passphrase);
      const calls: string[] = [];
      vi.stubGlobal('fetch', async (u: string | URL, init?: RequestInit) => {
        const url = new URL(u);
        expect(url.origin).toBe(origin);
        expect(new Headers(init?.headers).has('Authorization')).toBe(true);
        expect(init?.credentials).toBe('omit');
        calls.push(`${init?.method} ${url.pathname}`);
        if (init?.method === 'PROPFIND')
          return redirectedTo(multi(row(`/canonical/${name}`)), `${origin}/canonical/`);
        return url.pathname === `/${folder}/${name}`
          ? new Response(bytes as BodyInit)
          : new Response(invalid, { status: invalid ? 200 : 404 });
      });
      expect(await listRemoteBackups(config)).toEqual([name]);
      if (passphrase) {
        expect(await openRemoteBackup(config, name, '')).toMatchObject({
          ok: false,
          needsPassphrase: true,
        });
        expect(calls).toEqual(['PROPFIND /alias', `GET /canonical/${name}`, `GET /alias/${name}`]);
        calls.pop();
        calls.pop();
      }
      const result = await openRemoteBackup(config, name, passphrase ?? '');
      expect({ calls, result }).toMatchObject({
        calls: [
          'PROPFIND /alias',
          `GET /canonical/${name}`,
          ...(folder === 'alias' ? [`GET /alias/${name}`] : []),
        ],
        result: { ok: true, value: { customCss } },
      });
    },
  );
});

describe('file names', () => {
  it('a long device name keeps its stable id at the end', () => {
    const name = backupName(new Date(0), 'A very long device name indeed-aa12345678');
    expect(name).toMatch(/-aa12345678\.vcb$/);
    expect(BACKUP_FILE.test(name)).toBe(true);
  });

  it('a long name with an astral letter at the cut stays valid and URL-encodable', () => {
    const device = `${'x'.repeat(18)}\u{10400}long label here-aa12345678`;
    const name = backupName(date(1), device, '11111111');
    expect(() => encodeURIComponent(name)).not.toThrow();
    expect(name).toMatch(BACKUP_FILE);
    expect(name).toMatch(/-aa12345678\.vcb$/);
  });
});

describe('stored config and status', () => {
  it('an old config with a keep count still loads and saves unchanged', () => {
    const old = { ...cfg, keep: 30 };
    expect(parseConfig(old).keep).toBe(30);
    expect(prepareSave(parseConfig(old), '', false).config.keep).toBe(30);
  });

  it('moves an unversioned status to version 1 with its last-success fields', () => {
    const old = {
      at: 1,
      checkedAt: 2,
      name: 'n.vcb',
      hash: 'h',
      to: 'webdav:x',
      error: 'e',
      skipped: true,
    };
    expect(parseStatus(old)).toEqual({ version: 1, ...old });
    expect(parseStatus(parseStatus(old))).toEqual({ version: 1, ...old });
    expect(parseStatus(undefined)).toEqual({ version: 1 });
  });

  it('validates every field, and an unknown version never suppresses a backup', () => {
    expect(
      parseStatus({
        at: 'x',
        checkedAt: Number.NaN,
        name: 1,
        hash: {},
        to: [],
        error: 0,
        skipped: 'y',
      }),
    ).toEqual({ version: 1 });
    expect(parseStatus({ version: 2, at: 1, hash: 'h', to: 'x' })).toEqual({
      version: 1,
      at: 1,
      to: 'x',
    });
  });

  it('drops what earlier builds of cleanup wrote: pending state, own lists, retention warnings', () => {
    const kept = { version: 1, at: 1, checkedAt: 1, name: 'n.vcb', hash: 'h', to: 'x' };
    // An interrupted cleanup also drops the hash: the next run uploads and verifies a fresh copy.
    const { hash: _, ...unhashed } = kept;
    expect(parseStatus({ ...kept, cleanup: 'pending' })).toEqual(unhashed);
    expect(parseStatus({ ...kept, cleanup: false })).toEqual(unhashed);
    expect(parseStatus({ ...kept, own: { to: 'x', names: ['n.vcb'] } })).toEqual(kept);
    expect(parseStatus({ ...kept, error: 'Retention failed: 2 copies were kept' })).toEqual(kept);
    // A real failure whose text merely contains the prefix stays.
    const failed = { ...kept, error: 'Backup failed: Retention failed: quota exceeded' };
    expect(parseStatus(failed)).toEqual(failed);
  });

  it.each([
    ['a pending cleanup', { cleanup: 'pending' }],
    ['a retention warning', { error: 'Retention failed: 3 copies could not be read back' }],
    ['both', { cleanup: 'pending', error: 'Retention failed: too many or too large copies' }],
  ])('a status left with %s leaves no lasting warning or block', async (_label, leftover) => {
    const { files, target } = memory();
    const { data, input, deps } = setup(() => target);
    const first = await runBackup(deps);
    data[STATUS_KEY] = { ...first, ...leftover };
    const daily = parseConfig(cfg);
    const later = date(30).getTime();
    // An old pending state is no longer a failure, however long ago it was written.
    expect(backupHealth(daily, parseStatus(data[STATUS_KEY]), first.at ?? 0)).toBe('ok');
    input.day = 2;
    const same = await runBackup(deps);
    const pending = 'cleanup' in leftover;
    // A pending cleanup may have been interrupted after its copy went missing: upload again.
    if (pending) expect(same.skipped).toBeUndefined();
    else expect(same).toMatchObject({ skipped: true, name: first.name });
    expect(same).not.toHaveProperty('error');
    expect(data[STATUS_KEY]).not.toHaveProperty('cleanup');
    input.css = 'changed';
    input.day = 3;
    const next = await runBackup(deps);
    expect(next.skipped).toBeUndefined();
    expect(files.size).toBe(pending ? 3 : 2);
    expect(backupHealth(daily, parseStatus(data[STATUS_KEY]), date(3).getTime())).toBe('ok');
    expect(backupHealth(daily, parseStatus(data[STATUS_KEY]), later)).toBe('stale');
  });

  it('a status of an unknown version gets a new backup even when nothing changed', async () => {
    const { files, target } = memory();
    const { data, input, deps } = setup(() => target);
    const first = await runBackup(deps);
    data[STATUS_KEY] = { ...first, version: 2 };
    input.day = 2;
    expect((await runBackup(deps)).skipped).toBeUndefined();
    expect(files.size).toBe(2);
  });

  it('a leftover pending status with a failed upload reports the failure only', async () => {
    const { deps, data } = setup(() => ({
      put: async () => {
        throw new Error('offline');
      },
    }));
    data[STATUS_KEY] = { version: 1, at: 1, cleanup: 'pending' };
    const result = await runBackup(deps);
    expect(result).toEqual({ version: 1, at: 1, error: 'offline', skipped: false });
  });

  it('an unchanged run keeps a migrated status', async () => {
    const { target } = memory();
    const { data, input, deps } = setup(() => target);
    const first = await runBackup(deps);
    const { version: _v, ...unversioned } = first;
    data[STATUS_KEY] = unversioned;
    input.day = 2;
    expect(await runBackup(deps)).toEqual({
      ...first,
      skipped: true,
      checkedAt: date(2).getTime(),
    });
  });
});
