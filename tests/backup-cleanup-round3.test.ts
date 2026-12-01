/* biome-ignore-all lint/style/noNonNullAssertion: fixture lookups are known to exist */
// Round 3 review of PR #47: cleanup deletes only copies it just decoded (item 73).
import { afterEach, expect, it, vi } from 'vitest';
import {
  CONFIG_KEY,
  RETENTION_ERROR_PREFIX,
  runBackup,
  STATUS_KEY,
} from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { BACKUP_FILE, backupName, deviceIdOf } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { type BackupTarget, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { uploadSession } from './backup-uploads';

const label = 'desktop-aa12345678';
const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const filename = (n: number, device = label) => backupName(day(n), device);
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const bytes = (n: number, css: string, key = '') =>
  encode(buildFullBackup(parts(css), '1.3.0', day(n)), key);

afterEach(() => vi.useRealTimers());

function remote() {
  const files = new Map<string, Uint8Array>();
  const getNames: string[] = [];
  const deleted: string[] = [];
  const get = async (name: string) => {
    getNames.push(name);
    const found = files.get(name);
    if (!found) throw new Error('Fixture file missing');
    return found;
  };
  const target: Required<Pick<BackupTarget, 'put' | 'get' | 'read' | 'list' | 'delete'>> = {
    put: async (name, body) => void files.set(name, body),
    get,
    read: async (name) => ({ bytes: await get(name), version: '"v"' }),
    list: async () => [...files.keys()],
    delete: async (name) => {
      deleted.push(name);
      files.delete(name);
    },
  };
  return { target, files, getNames, deleted };
}

/** `own`: what this browser session uploaded (round 6: only that can be deleted). */
function device(
  target: BackupTarget,
  name = label,
  keep = 2,
  own: Iterable<[string, Uint8Array]> = [],
  key = '',
) {
  const config = { interval: 'daily', keep, target: 'webdav', passphrase: key };
  const state: Record<string, unknown> = {
    [CONFIG_KEY]: config,
  };
  const clock = { day: 4, css: 'new', label: name };
  const deps = {
    target: () => target,
    session: uploadSession(config, own),
    storage: {
      get: async (key: string) => ({ [key]: state[key] }),
      set: async (patch: Record<string, unknown>) => void Object.assign(state, patch),
    },
    collect: async () => parts(clock.css),
    device: async () => clock.label,
    version: '1.3.0',
    now: () => day(clock.day),
  };
  return { deps, clock, config, state };
}

it('preserves an older usable file under the previous passphrase and a partial file', async () => {
  const { target, files, getNames, deleted } = remote();
  const oldKey = filename(1);
  const partial = filename(2);
  const recent = filename(3);
  files.set(oldKey, await bytes(1, 'only with previous passphrase', 'previous'));
  files.set(partial, new Uint8Array([31, 139]));
  files.set(recent, await bytes(3, 'recent', 'current'));
  expect(await decode(files.get(oldKey)!, 'previous')).toMatchObject({
    customCss: 'only with previous passphrase',
  });
  const profile = device(target, label, 2, files, 'current');
  const run = await runBackup(profile.deps, true);
  expect(await decode(files.get(run.name!)!, 'current')).toMatchObject({ customCss: 'new' });
  expect({
    deleted,
    oldKeyRead: getNames.includes(oldKey),
    partialRead: getNames.includes(partial),
  }).toMatchObject({ deleted: [] });
});

it('reports incomplete verification as a retention warning while keeping the successful upload', async () => {
  const { target, files, deleted } = remote();
  files.set(filename(3), new Uint8Array([31, 139]));
  const profile = device(target);
  const run = await runBackup(profile.deps, true);
  expect(await decode(files.get(run.name!)!)).toMatchObject({ customCss: 'new' });
  expect(profile.state[STATUS_KEY]).toEqual(run);
  expect(deleted).toEqual([]);
  expect(run.error?.startsWith(RETENTION_ERROR_PREFIX)).toBe(true);
});

it('keeps the previous actual restore point across consecutive runs after clock rollback', async () => {
  const { target, files } = remote();
  const profile = device(target);
  for (const n of [20, 21]) {
    profile.clock.day = n;
    profile.clock.css = `before rollback: ${n}`;
    await runBackup(profile.deps, true);
  }
  profile.clock.day = 2;
  profile.clock.css = 'previous actual restore point';
  const previous = await runBackup(profile.deps, true);
  expect(await decode(files.get(previous.name!)!)).toMatchObject({
    customCss: 'previous actual restore point',
  });
  profile.clock.day = 3;
  profile.clock.css = 'current actual restore point';
  const current = await runBackup(profile.deps, true);
  expect(await decode(files.get(current.name!)!)).toMatchObject({
    customCss: 'current actual restore point',
  });
  expect(files.has(previous.name!)).toBe(true);
});

it('one repeated listing entry does not prove two kept backups', async () => {
  const { target, files, deleted } = remote();
  const previous = filename(3);
  files.set(previous, await bytes(3, 'previous real copy'));
  target.list = async () => {
    const current = [...files.keys()].find((n) => n !== previous)!;
    return [current, previous, current];
  };
  const profile = device(target);
  const run = await runBackup(profile.deps, true);
  expect(await decode(files.get(run.name!)!)).toMatchObject({ customCss: 'new' });
  expect(deleted).toEqual([]);
  expect(files.has(previous)).toBe(true);
});

it('a rename with the same stable id retains the intended same-profile cleanup', async () => {
  const { target, files } = remote();
  const profile = device(target, 'before-aa12345678', 1);
  const first = await runBackup(profile.deps, true);
  profile.clock.day++;
  profile.clock.label = 'after-aa12345678';
  const second = await runBackup(profile.deps, true);
  expect(files.has(first.name!)).toBe(false);
  expect(deviceIdOf(second.name!)).toBe('aa12345678');
});

it('cleanup verification that outlives its deadline does not delete and keeps verified upload status', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { target, files, deleted } = remote();
  const older = filename(2);
  const delayed = filename(3);
  files.set(older, await bytes(2, 'older'));
  files.set(delayed, await bytes(3, 'recent'));
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = target.read;
  target.read = async (name) => {
    if (name === delayed) {
      reached.resolve();
      await release.promise;
    }
    return read(name);
  };
  const profile = device(target, label, 2, files);
  const pending = runBackup(profile.deps, true);
  await reached.promise;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const finished = await pending;
  expect(finished.error?.startsWith(RETENTION_ERROR_PREFIX)).toBe(true);
  expect(profile.state[STATUS_KEY]).toEqual(finished);
  expect(files.has(finished.name!)).toBe(true);
  release.resolve();
  await vi.waitFor(() => expect(files.has(older)).toBe(true));
  expect(deleted).toEqual([]);
});

it('keeps a long name with an astral letter at the truncation boundary valid and URL-encodable', () => {
  const device = `${'x'.repeat(18)}\u{10400}long label here-aa12345678`;
  const name = backupName(day(1), device, '11111111');
  expect(() => encodeURIComponent(name)).not.toThrow();
  expect(name).toMatch(BACKUP_FILE);
  expect(deviceIdOf(name)).toBe('aa12345678');
});

it('lists and opens the same backup when only the WebDAV folder URL redirects', async () => {
  const origin = 'https://archive.invalid';
  const name = filename(1);
  const payload = await bytes(1, 'same-origin folder alias');
  const calls: { path: string; auth: boolean }[] = [];
  const target = webdavTarget(
    { url: `${origin}/alias`, user: 'fixture', password: 'fixture' },
    async (url, init) => {
      const u = new URL(String(url));
      const auth = new Headers(init?.headers).has('Authorization');
      expect(!auth || u.origin === origin).toBe(true);
      calls.push({ path: u.pathname, auth });
      if (init?.method === 'PROPFIND' && u.pathname === '/alias') {
        const response = new Response(
          '<multistatus xmlns="DAV:"><response><href>/canonical/' +
            name +
            '</href>' +
            '<propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat>' +
            '</response></multistatus>',
          { status: 207, headers: { 'Content-Type': 'application/xml' } },
        );
        Object.defineProperties(response, {
          url: { value: `${origin}/canonical/` },
          redirected: { value: true },
        });
        return response;
      }
      return u.pathname === `/canonical/${name}`
        ? new Response(payload as BodyInit)
        : new Response(null, { status: 404 });
    },
  );
  const [candidate] = (await target.listRestorable?.()) ?? [];
  expect(candidate).toBe(name);
  await expect(target.get?.(candidate!)).resolves.toEqual(payload);
  expect(calls.map(({ path }) => path)).toEqual(['/alias', `/canonical/${name}`]);
});
