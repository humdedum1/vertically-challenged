/* biome-ignore-all lint/style/noNonNullAssertion: fixture lookups are known to exist */
import { afterEach, expect, it, vi } from 'vitest';
import { type BackupConfig, CONFIG_KEY, runBackup } from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { BACKUP_FILE, backupName, deviceIdOf } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { type BackupTarget, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { uploadSession } from './backup-uploads';

const cfg = { interval: 'daily', target: 'webdav', keep: 2 };
const dav = { url: 'https://archive.invalid/backups', user: 'fixture', password: 'fixture' };
const status = '<status>HTTP/1.1 200 OK</status>';
const resource = (href: string, property = '<resourcetype/>') =>
  `<response><href>${href}</href><propstat><prop>${property}</prop>${status}</propstat></response>`;
const multistatus = (...rows: string[]) =>
  new Response(`<multistatus xmlns="DAV:">${rows.join('')}</multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  });

function setup(target: (config: BackupConfig) => BackupTarget) {
  const data: Record<string, unknown> = { [CONFIG_KEY]: { ...cfg, webdav: dav } };
  const input = { css: 'original', second: 0 };
  return {
    data,
    input,
    deps: {
      target,
      session: uploadSession(),
      storage: {
        get: async (key: string) => ({ [key]: data[key] }),
        set: async (values: Record<string, unknown>) => void Object.assign(data, values),
      },
      collect: async () => ({
        settings: DEFAULT_SETTINGS,
        themes: [],
        layouts: [],
        sessions: [],
        customCss: input.css,
      }),
      version: '1.3.0',
      device: async () => 'desktop-aa12345678',
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, input.second)),
    },
  };
}

afterEach(() => vi.useRealTimers());

// Review round 2 of PR #47: cleanup, a queued alarm, and a redirected restore folder.
it('a queued alarm does not upload after its schedule is switched off', async () => {
  const reachedList = Promise.withResolvers<void>();
  const finishList = Promise.withResolvers<void>();
  const destinations: string[] = [];
  let last: Uint8Array = new Uint8Array();
  const { data, input, deps } = setup((config) => ({
    put: async (_name, bytes) => {
      destinations.push(config.webdav.url);
      last = bytes;
    },
    list: async () => {
      reachedList.resolve();
      await finishList.promise;
      return [];
    },
    delete: async () => {},
    get: async () => last,
    read: async () => ({ bytes: last }),
  }));
  const forced = runBackup(deps, true);
  await reachedList.promise;
  input.css = 'changed while the alarm is queued';
  const alarm = runBackup(deps);
  await new Promise<void>((resolve) => setImmediate(resolve));
  data[CONFIG_KEY] = {
    ...cfg,
    interval: 'off',
    webdav: { ...dav, url: 'https://archive.invalid/replacement' },
  };
  finishList.resolve();
  await forced;
  await alarm;
  expect(destinations).toEqual([dav.url]);
});

it('lists a saved legacy WebDAV alias whose server redirects to a canonical folder', async () => {
  const name = 'vc-backup-20260101-000000-desktop.vcb';
  const response = multistatus(
    resource('/canonical/', '<resourcetype><collection/></resourcetype>'),
    resource('/canonical/' + name),
  );
  Object.defineProperties(response, {
    url: { value: 'https://archive.invalid/canonical/' },
    redirected: { value: true },
  });
  const requests: string[] = [];
  const target = webdavTarget(dav, async (url) => {
    requests.push(String(url));
    return response;
  });
  await expect(target.listRestorable?.()).resolves.toEqual([name]);
  expect(requests).toEqual([dav.url]);
});

it('an interrupted partial file does not displace a verified retained copy', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const files = new Map<string, Uint8Array>();
  const writingPartial = Promise.withResolvers<void>();
  let partial: string | undefined;
  const target: BackupTarget = {
    put: async (name, bytes, signal) => {
      if (input.second !== 1) {
        files.set(name, bytes);
        return;
      }
      partial = name;
      files.set(name, bytes.slice(0, 8));
      writingPartial.resolve();
      await new Promise<void>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    get: async (name) => files.get(name)!,
    read: async (name) => ({ bytes: files.get(name)!, version: '"v"' }),
    list: async () => [...files.keys()],
    delete: async (name) => void files.delete(name),
  };
  const { input, deps } = setup(() => target);
  const first = await runBackup(deps, true);
  expect(await decode(files.get(first.name!)!, '')).toMatchObject({ customCss: 'original' });
  input.second = 1;
  const interrupted = runBackup(deps, true);
  await writingPartial.promise;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect((await interrupted).error).toMatch(/did not finish in time/);
  input.second = 2;
  input.css = 'latest';
  const last = await runBackup(deps, true);
  // The partial copy is this profile's (recorded before its upload) but unreadable: kept, warned.
  expect(last.error).toMatch(
    /1 copies could not be read back as uploaded with the current passphrase and were kept/,
  );
  expect(await decode(files.get(last.name!)!, '')).toMatchObject({ customCss: 'latest' });
  expect(await decode(files.get(partial!)!, '').catch(() => 'invalid')).toBe('invalid');
  expect(files.has(first.name!)).toBe(true);
});

it('device B cleanup keeps device A’s last verified backup after A has three partial uploads', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const files = new Map<string, Uint8Array>();
  let writingPartial = Promise.withResolvers<void>();
  let failUpload = false;
  const target = webdavTarget(dav, async (url, init) => {
    const path = new URL(String(url)).pathname;
    const name = path.split('/').at(-1) ?? '';
    if (init?.method === 'PUT') {
      const bytes = init.body as Uint8Array;
      files.set(name, failUpload ? bytes.slice(0, 8) : bytes);
      if (!failUpload) return new Response(null, { status: 201 });
      writingPartial.resolve();
      await new Promise<void>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    if (init?.method === 'GET')
      return new Response(files.get(name) as BodyInit, { headers: { ETag: '"fixture"' } });
    if (init?.method === 'PROPFIND') {
      if (new Headers(init.headers).get('Depth') === '0')
        return multistatus(resource(path, '<resourcetype/><getetag>"fixture"</getetag>'));
      return multistatus(...[...files.keys()].map((file) => resource('/backups/' + file)));
    }
    if (init?.method === 'DELETE') {
      expect(new Headers(init.headers).get('If-Match')).toBe('"fixture"');
      files.delete(name);
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected fixture request');
  });
  const first = setup(() => target);
  first.data[CONFIG_KEY] = { ...cfg, keep: 3, webdav: dav };
  const a = await runBackup(first.deps, true);
  expect(await decode(files.get(a.name!)!, '')).toMatchObject({ customCss: 'original' });
  failUpload = true;
  for (let second = 1; second <= 3; ++second) {
    first.input.second = second;
    writingPartial = Promise.withResolvers<void>();
    const interrupted = runBackup(first.deps, true);
    await writingPartial.promise;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await interrupted).toMatchObject({ name: a.name, error: /did not finish in time/ });
  }

  failUpload = false;
  const second = setup(() => target);
  second.data[CONFIG_KEY] = { ...cfg, keep: 3, webdav: dav };
  second.input.second = 4;
  second.input.css = 'another device';
  const b = await runBackup({ ...second.deps, device: async () => 'desktop-bb12345678' }, true);
  expect(await decode(files.get(b.name!)!, '')).toMatchObject({ customCss: 'another device' });
  const deviceAFiles = [...files.entries()].filter(([name]) => name.endsWith('aa12345678.vcb'));
  const deviceADecoded = await Promise.all(
    deviceAFiles.map(async ([, bytes]) => decode(bytes, '').catch(() => 'invalid')),
  );
  expect({ verifiedCopyExists: files.has(a.name!), deviceADecoded }).toMatchObject({
    verifiedCopyExists: true,
    deviceADecoded: expect.arrayContaining([expect.objectContaining({ customCss: 'original' })]),
  });
});

it('cleanup never reads or deletes another device, and keeps copies under another passphrase', async () => {
  const files = new Map<string, Uint8Array>();
  const read: string[] = [];
  const deleted: string[] = [];
  const target: BackupTarget = {
    put: async (name, bytes) => void files.set(name, bytes),
    get: async (name) => files.get(name)!,
    read: async (name) => {
      read.push(name);
      return { bytes: files.get(name)!, version: '"v"' };
    },
    list: async () => [...files.keys()],
    delete: async (name) => {
      deleted.push(name);
      files.delete(name);
    },
  };
  const parts = {
    settings: DEFAULT_SETTINGS,
    themes: [],
    layouts: [],
    sessions: [],
    customCss: 'x',
  };
  const old = async (passphrase: string) =>
    encode(buildFullBackup(parts, '1.3.0', new Date(0)), passphrase);
  const other = 'vc-backup-20250101-000000-desktop-bb12345678.vcb';
  const legacy = 'vc-backup-20250101-000000-desktop.vcb';
  const oldKey = 'vc-backup-20250102-000000--11111111-desktop-aa12345678.vcb';
  const oldest = 'vc-backup-20250101-000000--11111111-desktop-aa12345678.vcb';
  files.set(other, await old(''));
  files.set(legacy, await old(''));
  files.set(oldest, await old('new'));
  files.set(oldKey, await old('previous'));
  const { data, input, deps } = setup(() => target);
  data[CONFIG_KEY] = { ...cfg, keep: 2, passphrase: 'new', webdav: dav };
  // This browser session uploaded both of its copies here.
  deps.session = uploadSession(
    data[CONFIG_KEY],
    [...files].filter(([n]) => n === oldest || n === oldKey),
  );
  const run = await runBackup(deps, true);
  // The old-passphrase copy is kept, and says so.
  expect(run.error).toMatch(
    /1 copies could not be read back as uploaded with the current passphrase/,
  );
  // The old-passphrase copy does not count; the oldest copy is the second verified one, so stays.
  expect(read).not.toContain(other);
  expect(read).not.toContain(legacy);
  expect(deleted).toEqual([]);
  input.second = 1;
  await runBackup(deps, true);
  // Now two copies under the current passphrase are verified; only the oldest decoded one goes.
  expect(deleted).toEqual([oldest]); // the old-passphrase copy stays until removed by hand
  expect(files.has(other) && files.has(legacy)).toBe(true);
});

it('Back up now still runs with the schedule off', async () => {
  const names: string[] = [];
  const { data, deps } = setup(() => ({ put: async (name) => void names.push(name) }));
  data[CONFIG_KEY] = { ...cfg, interval: 'off', webdav: dav };
  expect((await runBackup(deps)).name).toBeUndefined();
  expect((await runBackup(deps, true)).error).toBeUndefined();
  expect(names).toHaveLength(1);
});

it('a long device name keeps its stable id at the end of the file name', () => {
  const name = backupName(new Date(0), 'A very long device name indeed-aa12345678');
  expect(deviceIdOf(name)).toBe('aa12345678');
  expect(BACKUP_FILE.test(name)).toBe(true);
});
