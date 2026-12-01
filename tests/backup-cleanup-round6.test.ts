/* biome-ignore-all lint/style/noNonNullAssertion: fixture lookups are known to exist */
// Codex review round 6 of PR #47 (item 73): what may authorize a cleanup delete, S3 evidence,
// warnings, interrupted cleanup and the status record. The mocks are the review's, with a
// storage.session stand-in: `SESSION` in a state is one browser session, which a copied profile
// or a restarted browser does not have.
import { describe, expect, it } from 'vitest';
import {
  type BackupStatus,
  backupHealth,
  CONFIG_KEY,
  parseConfig,
  parseStatus,
  runBackup,
  STATUS_KEY,
  type StorageLike,
  UPLOADS_KEY,
  type Upload,
} from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { backupName, deviceIdOf } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { type BackupTarget, s3Target, webdavTarget } from '../src/backup/targets';
import { s3ListedKeys } from '../src/backup/webdav-properties';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { uploadSession } from './backup-uploads';

const dav = { url: 'https://archive.invalid/copies', user: 'account-a', password: 'mock' };
const device = 'desktop-ab12345678';
const cfg = { target: 'webdav', webdav: dav, keep: 1 };
const date = (day: number) => new Date(Date.UTC(2026, 0, day));
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const payload = (day: number, css: string) =>
  encode(buildFullBackup(parts(css), '1.3.0', date(day)));
const row = (path: string, props = '<resourcetype/>') =>
  `<response><href>${path}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
const collection = '<resourcetype><collection/></resourcetype>';
const multi = (...rows: string[]) =>
  new Response(`<multistatus xmlns="DAV:">${rows.join('')}</multistatus>`, {
    status: 207,
    headers: { 'Content-Type': 'application/xml' },
  });
type File = { bytes: Uint8Array; tag: string };
type State = Record<string, unknown>;

/** The browser session of each state object: a structuredClone (copied profile) has none. */
const sessions = new WeakMap<State, StorageLike>();
function sessionOf(state: State): StorageLike {
  let session = sessions.get(state);
  if (!session) {
    session = uploadSession();
    sessions.set(state, session);
  }
  return session;
}
const restartBrowser = (state: State) => sessions.delete(state);
const uploadsOf = async (state: State) =>
  ((await sessionOf(state).get(UPLOADS_KEY))[UPLOADS_KEY] as Upload[]).map((u) => u.name);

function run(
  state: State,
  target: BackupTarget,
  day: number,
  css = 'normal',
  label = device,
  force = true,
) {
  const storage = {
    get: async (key: string) => ({ [key]: structuredClone(state[key]) }),
    set: async (patch: State) => void Object.assign(state, structuredClone(patch)),
  };
  return runBackup(
    {
      storage,
      session: sessionOf(state),
      target: () => target,
      device: async () => label,
      version: '1.3.0',
      collect: async () => parts(css),
      now: () => date(day),
    },
    force,
  );
}

function webdav(files = new Map<string, File>(), config = dav) {
  const deletes: string[] = [];
  let putFixture: ((name: string) => Response) | undefined;
  let collectionAtProof: string | undefined;
  const target = webdavTarget(config, async (input, init) => {
    const path = new URL(String(input)).pathname;
    const name = decodeURIComponent(path.split('/').at(-1) ?? '');
    const headers = new Headers(init?.headers);
    const file = files.get(name);
    switch (init?.method) {
      case 'PUT':
        if (putFixture) return putFixture(name);
        files.set(name, { bytes: init?.body as Uint8Array, tag: `"put-${name}"` });
        return new Response(null, { status: 201 });
      case 'GET':
        if (!file) return new Response(null, { status: 404 });
        return new Response(file.bytes as BodyInit, { headers: { ETag: file.tag } });
      case 'PROPFIND':
        if (headers.get('Depth') === '1')
          return multi(
            row('/copies/', collection),
            ...[...files.keys()].map((n) => row(`/copies/${n}`)),
          );
        if (collectionAtProof === name) return multi(row(path, collection));
        if (!file) return new Response(null, { status: 404 });
        return multi(row(path, `<resourcetype/><getetag>${file.tag}</getetag>`));
      case 'DELETE':
        if (headers.get('If-Match') !== file?.tag) return new Response(null, { status: 412 });
        deletes.push(name);
        files.delete(name);
        return new Response(null, { status: 204 });
    }
    throw new Error('unexpected request');
  });
  return {
    files,
    deletes,
    target,
    rejectPutWith: (callback?: typeof putFixture) => {
      putFixture = callback;
    },
    replaceWithCollectionAtProof: (name: string) => {
      collectionAtProof = name;
    },
  };
}

function s3(endpoint: string, enforce = true, bucket = 'mock') {
  const c = {
    endpoint,
    bucket,
    region: 'us-east-1',
    prefix: '',
    accessKey: 'mock',
    secretKey: 'mock',
  };
  const files = new Map<string, File>();
  const deletes: string[] = [];
  let omitted: string | undefined;
  let replaceAfterGet: { name: string; file: File } | undefined;
  const target = s3Target(c, async (input, init) => {
    const url = new URL(String(input));
    const name = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
    const file = files.get(name);
    switch (init?.method) {
      case 'PUT':
        files.set(name, { bytes: init?.body as Uint8Array, tag: `"put-${name}"` });
        return new Response(null, { status: 200 });
      case 'GET':
        if (url.searchParams.has('list-type')) {
          const keys = [...files.keys()]
            .filter((n) => n !== omitted)
            .map((n) => `<Contents><Key>${n}</Key></Contents>`)
            .join('');
          return new Response(
            omitted
              ? `<ListBucketResult><!-- <IsTruncated>false</IsTruncated> -->${keys}`
              : `<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`,
          );
        }
        if (!file) return new Response(null, { status: 404 });
        if (replaceAfterGet?.name === name) files.set(name, replaceAfterGet.file);
        return new Response(file.bytes as BodyInit, { headers: { ETag: file.tag } });
      case 'DELETE':
        if (enforce && new Headers(init.headers).get('If-Match') !== file?.tag)
          return new Response(null, { status: 412 });
        deletes.push(name);
        files.delete(name);
        return new Response(null, { status: 204 });
    }
    throw new Error('unexpected request');
  });
  const state: State = { [CONFIG_KEY]: { target: 's3', s3: c, keep: 1 } };
  return {
    files,
    deletes,
    target,
    state,
    setKeep: (keep: number) => {
      state[CONFIG_KEY] = { target: 's3', s3: c, keep };
    },
    corruptListingOmitting: (name: string) => {
      omitted = name;
    },
    replaceAfterGet: (name: string, file: File) => {
      replaceAfterGet = { name, file };
    },
  };
}

it('prunes two obsolete uploads after four ordinary drives with keep=2', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: { ...cfg, keep: 2 } };
  const names: string[] = [];
  for (const day of [1, 2, 3, 4]) {
    const result = await run(state, drive.target, day);
    expect(result.error).toBeUndefined();
    names.push(result.name!);
  }
  expect(drive.deletes).toEqual(names.slice(0, 2));
  expect([...drive.files.keys()]).toEqual(names.slice(2));
});

it('keeps a valid foreign file that replaced a previously recorded file before this run', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const original = (await run(state, drive.target, 1)).name!;
  const foreign = await payload(1, 'the other device’s only usable copy');
  expect(await decode(foreign)).toMatchObject({ customCss: 'the other device’s only usable copy' });
  drive.files.set(original, { bytes: foreign, tag: '"foreign-revision"' });
  const result = await run(state, drive.target, 2);
  expect({
    deletes: drive.deletes,
    foreignPresent: drive.files.get(original)?.bytes === foreign,
    warning: result.error?.startsWith('Retention failed: ') ?? false,
  }).toEqual({ deletes: [], foreignPresent: true, warning: true });
});

it('a failed upload that accepted no bytes grants no permission to delete a foreign file', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const foreign = await payload(1, 'sole foreign backup');
  let attempted = '';
  drive.rejectPutWith((name) => {
    attempted = name;
    drive.files.set(name, { bytes: foreign, tag: '"unrelated"' });
    return new Response(null, { status: 412 });
  });
  expect((await run(state, drive.target, 1)).error).toContain('HTTP 412');
  drive.rejectPutWith();
  const result = await run(state, drive.target, 2);
  expect({
    deletes: drive.deletes,
    foreignPresent: drive.files.has(attempted),
    warning: result.error?.startsWith('Retention failed: ') ?? false,
  }).toEqual({ deletes: [], foreignPresent: true, warning: true });
});

it('retains a correctly uploaded file when transport fails after storing it until it can verify it', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const originalPut = drive.target.put.bind(drive.target);
  drive.target.put = async (name, bytes, signal) => {
    await originalPut(name, bytes, signal);
    throw new Error('connection closed after write');
  };
  expect((await run(state, drive.target, 1)).error).toContain('connection closed');
  const [first] = drive.files.keys();
  drive.target.put = originalPut;
  expect((await run(state, drive.target, 2)).error).toBeUndefined();
  expect(drive.deletes).toEqual([first]);
});

it('does not transfer deletion rights when the same WebDAV URL now logs into another drive', async () => {
  const a = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const name = (await run(state, a.target, 1)).name!;
  const foreign = await payload(1, 'account B’s only usable copy');
  const bConfig = { ...dav, user: 'account-b' };
  const b = webdav(new Map([[name, { bytes: foreign, tag: '"account-b"' }]]), bConfig);
  state[CONFIG_KEY] = { ...cfg, webdav: bConfig };
  const result = await run(state, b.target, 2);
  expect({
    deletes: b.deletes,
    foreignPresent: b.files.has(name),
    warning: result.error?.startsWith('Retention failed: ') ?? false,
  }).toEqual({ deletes: [], foreignPresent: true, warning: true });
});

it('warns and leaves previous copies when switching away and returning to a different URL', async () => {
  const a = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const first = (await run(state, a.target, 1)).name!;
  const other = { ...dav, url: 'https://other.invalid/copies' };
  state[CONFIG_KEY] = { ...cfg, webdav: other };
  const b = webdav(undefined, other);
  await run(state, b.target, 2);
  state[CONFIG_KEY] = cfg;
  const result = await run(state, a.target, 3);
  expect(a.files.has(first)).toBe(true);
  expect(a.deletes).toEqual([]);
  expect(result.error).toContain('were not uploaded by this profile since the browser started');
});

it('independent profiles from a fully copied browser preserve the source device’s only backup', async () => {
  const drive = webdav();
  const profileA: State = { [CONFIG_KEY]: cfg };
  const sourceCopy = (await run(profileA, drive.target, 1, 'source unique data')).name!;
  const profileB = structuredClone(profileA);
  await run(profileB, drive.target, 2, 'clone different data');
  expect({ deletes: drive.deletes, sourcePresent: drive.files.has(sourceCopy) }).toEqual({
    deletes: [],
    sourcePresent: true,
  });
});

it('warns when a candidate becomes a collection after the file GET', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const name = (await run(state, drive.target, 1)).name!;
  drive.replaceWithCollectionAtProof(name);
  const result = await run(state, drive.target, 2);
  expect(drive.deletes).toEqual([]);
  expect(result.error ?? '').toMatch(/^Retention failed:/);
  expect(drive.files.has(name)).toBe(true);
  expect(await uploadsOf(state)).toContain(name);
});

it('requires S3 completeness from actual XML, without a comment supplying the marker', async () => {
  const drive = s3('https://s3.us-east-1.amazonaws.com');
  drive.setKeep(2);
  const a = await run(drive.state, drive.target, 1);
  const future = await run(drive.state, drive.target, 20);
  drive.setKeep(1);
  drive.corruptListingOmitting(future.name!);
  const b = await run(drive.state, drive.target, 2);
  expect({
    priorPresent: drive.files.has(a.name!),
    futurePresent: drive.files.has(future.name!),
    stillRecorded: (await uploadsOf(drive.state)).includes(future.name!),
    deletes: drive.deletes,
    warning: b.error?.startsWith('Retention failed: ') ?? false,
  }).toEqual({
    priorPresent: true,
    futurePresent: true,
    stillRecorded: true,
    deletes: [],
    warning: true,
  });
});

it('never sends DELETE to a separately hosted S3-compatible API on a non-S3 AWS service', async () => {
  const drive = s3('https://fixture.execute-api.us-east-1.amazonaws.com', false);
  const original = (await run(drive.state, drive.target, 1)).name!;
  const replacement = { bytes: await payload(1, 'replacement'), tag: '"replacement"' };
  drive.replaceAfterGet(original, replacement);
  const result = await run(drive.state, drive.target, 2);
  expect({
    deletes: drive.deletes,
    replacementPresent: drive.files.get(original) === replacement,
    warning: result.error?.startsWith('Retention failed: ') ?? false,
  }).toEqual({ deletes: [], replacementPresent: true, warning: true });
});

it('warns about an older local legacy copy whose 30-character label lost its device ID', async () => {
  const drive = webdav();
  const longDevice = 'desktop-very-long-renamed-name-ab12345678';
  const legacy = `vc-backup-20260101-000000-${longDevice.slice(0, 30)}.vcb`;
  drive.files.set(legacy, { bytes: await payload(1, 'local legacy archive'), tag: '"legacy"' });
  const state: State = { [CONFIG_KEY]: cfg };
  const result = await run(state, drive.target, 2, 'new local data', longDevice);
  expect(drive.files.has(legacy)).toBe(true);
  expect(result.error ?? '').toMatch(/^Retention failed:/);
});

it('does not treat interrupted cleanup as a verified unchanged run after worker restart', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: { ...cfg, interval: 'daily' } };
  await run(state, drive.target, 1);
  let firstReachedList!: () => void;
  const reachedList = new Promise<void>((resolve) => {
    firstReachedList = resolve;
  });
  let endList!: (value: string[]) => void;
  const listing = new Promise<string[]>((resolve) => {
    endList = resolve;
  });
  const first = run(
    state,
    {
      ...drive.target,
      list: async () => {
        firstReachedList();
        return listing;
      },
    },
    2,
    'new data',
  );
  await reachedList;
  // The same browser session: only the worker restarted (its storage object is new).
  const restartedState = structuredClone(state);
  sessions.set(restartedState, sessionOf(state));
  expect(restartedState[STATUS_KEY]).toMatchObject({ version: 1, cleanup: 'pending' });
  const restarted = await run(restartedState, drive.target, 3, 'new data', device, false);
  endList([]);
  await first;
  expect({
    left: drive.files.size,
    cleanSkip: Boolean(restarted.skipped) && !restarted.error,
  }).toEqual({
    left: 1,
    cleanSkip: false,
  });
  expect(restarted.error).toBeUndefined();
  expect(restarted.cleanup).toBeUndefined();
});

it('a full copy of the profile keeps the source’s copies and warns about them', async () => {
  const drive = webdav();
  const source: State = { [CONFIG_KEY]: cfg };
  const original = (await run(source, drive.target, 1, 'source data')).name!;
  const copy = structuredClone(source);
  const result = await run(copy, drive.target, 2, 'copy data');
  expect(drive.files.has(original)).toBe(true);
  expect(result.error).toMatch(/^Retention failed: 1 copies that may be this device's/);
  // The source still cleans up its own copy, and never the copied profile's.
  const next = await run(source, drive.target, 3, 'source again');
  expect(drive.deletes).toEqual([original]);
  expect(drive.files.has(result.name!)).toBe(true);
  expect(next.error).toMatch(/1 copies that may be this device's/);
});

it('after a browser restart keeps the earlier copies, warns, and cleans up only newer ones', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const before = (await run(state, drive.target, 1)).name!;
  restartBrowser(state);
  const second = await run(state, drive.target, 2);
  expect(drive.deletes).toEqual([]);
  expect(second.error).toMatch(/^Retention failed: 1 copies/);
  const third = await run(state, drive.target, 3);
  expect(drive.deletes).toEqual([second.name]);
  expect([...drive.files.keys()]).toEqual([before, third.name]);
  expect(third.error).toMatch(/^Retention failed: 1 copies/);
});

it.each(['missing', 'failing', 'malformed'])(
  'deletes nothing and warns with a %s session store',
  async (kind) => {
    const drive = webdav();
    const state: State = { [CONFIG_KEY]: cfg };
    const first = (await run(state, drive.target, 1)).name!;
    const bad = {
      missing: undefined,
      failing: {
        get: async () => {
          throw new Error('gone');
        },
        set: async () => {
          throw new Error('gone');
        },
      },
      malformed: {
        get: async () => ({ [UPLOADS_KEY]: [null, { name: first }, 'x'] }),
        set: async () => {},
      },
    }[kind] as StorageLike | undefined;
    sessions.set(state, bad as StorageLike);
    const result = await runBackup(
      {
        storage: {
          get: async (key) => ({ [key]: state[key] }),
          set: async (patch) => void Object.assign(state, patch),
        },
        session: bad,
        target: () => drive.target,
        device: async () => device,
        version: '1.3.0',
        collect: async () => parts('next'),
        now: () => date(2),
      },
      true,
    );
    expect(result.name).toBeDefined();
    expect(drive.deletes).toEqual([]);
    expect(result.error).toMatch(/^Retention failed: 1 copies/);
  },
);

it('a changed password or an unchanged name with other bytes is another destination or copy', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  await run(state, drive.target, 1);
  state[CONFIG_KEY] = { ...cfg, webdav: { ...dav, password: 'rotated' } };
  const result = await run(state, drive.target, 2);
  expect(drive.deletes).toEqual([]);
  expect(result.error).toMatch(/^Retention failed:/);
});

it('warns about a recorded copy that is already a folder in the listing', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  const name = (await run(state, drive.target, 1)).name!;
  drive.files.delete(name);
  const target = webdavTarget(dav, async (input, init) => {
    const { pathname: path } = new URL(String(input));
    const file = drive.files.get(path.split('/').at(-1)!);
    if (init?.method === 'PUT') {
      drive.files.set(path.split('/').at(-1)!, { bytes: init.body as Uint8Array, tag: '"t"' });
      return new Response(null, { status: 201 });
    }
    if (init?.method === 'PROPFIND')
      return multi(
        row('/copies/', collection),
        row(`/copies/${name}/`, collection),
        ...[...drive.files.keys()].map((n) => row(`/copies/${n}`)),
      );
    if (init?.method === 'DELETE') throw new Error('unexpected DELETE');
    return file
      ? new Response(file.bytes as BodyInit, { headers: { ETag: file.tag } })
      : new Response(null, { status: 405 });
  });
  expect((await run(state, target, 2)).error).toMatch(
    /^Retention failed: 1 copies could not be read/,
  );
});

it('a failed delete still reports every other kept copy', async () => {
  const drive = webdav();
  const state: State = { [CONFIG_KEY]: cfg };
  await run(state, drive.target, 1);
  drive.files.set('vc-backup-20250101-000000-office.vcb', { bytes: new Uint8Array(), tag: '"o"' });
  const target = {
    ...drive.target,
    delete: async () => {
      throw new Error('HTTP 403');
    },
  };
  const result = await run(state, target, 2);
  expect(result.error).toMatch(/^Retention failed: HTTP 403; 1 copies that may be this device's/);
});

it('only another device’s reliable id stays silent', () => {
  expect(deviceIdOf('vc-backup-20260101-000000-desktop-bb12345678.vcb')).toBe('bb12345678');
  expect(deviceIdOf(backupName(date(1), `${'x'.repeat(40)}-bb12345678`, '11111111'))).toBe(
    'bb12345678',
  );
  // Cut at 30 by v1.3.0: the end may be any part of the name or id.
  expect(deviceIdOf(`vc-backup-20260101-000000-${'x'.repeat(19)}-bb12345678.vcb`)).toBeUndefined();
  expect(deviceIdOf('vc-backup-20260101-000000-office.vcb')).toBeUndefined();
});

describe('S3 deletes', () => {
  it.each([
    ['https://s3.amazonaws.com', 'mock', true],
    ['https://s3.eu-north-1.amazonaws.com/', 'mock', true],
    ['https://s3.dualstack.ap-southeast-2.amazonaws.com', 'mock', true],
    ['http://s3.us-east-1.amazonaws.com', 'mock', false],
    ['https://s3.us-east-1.amazonaws.com:8443', 'mock', false],
    ['https://s3.us-east-1.amazonaws.com/proxy', 'mock', false],
    ['https://s3.us-east-1.amazonaws.com.evil.invalid', 'mock', false],
    ['https://x.s3.us-east-1.amazonaws.com', 'mock', false],
    ['https://user@s3.us-east-1.amazonaws.com', 'mock', false],
    ['https://s3-website-us-east-1.amazonaws.com', 'mock', false],
    ['https://s3-control.us-east-1.amazonaws.com', 'mock', false],
    ['https://s3-outposts.us-east-1.amazonaws.com', 'mock', false],
    ['https://s3express-control.us-east-1.amazonaws.com', 'mock', false],
    ['https://s3.execute-api.us-east-1.amazonaws.com', 'mock', false],
    ['https://s3.us-gov-west-1.amazonaws.com', 'mock', false],
    ['https://s3.cn-north-1.amazonaws.com.cn', 'mock', false],
    ['https://s3.us-east-1.amazonaws.com', 'fs-abc-ext-s3alias', false],
    ['https://s3.us-east-1.amazonaws.com', 'fn--ol-s3', false],
    ['https://s3.us-east-1.amazonaws.com', 'b--use1-az4--x-s3', false],
  ])('%s bucket %s: sends DELETE %s', async (endpoint, bucket, sends) => {
    const drive = s3(endpoint, true, bucket);
    const first = (await run(drive.state, drive.target, 1)).name!;
    const result = await run(drive.state, drive.target, 2);
    expect(drive.deletes).toEqual(sends ? [first] : []);
    expect(result.error ?? '').toMatch(sends ? /^$/ : /^Retention failed: old copies were kept/);
  });

  it.each([301, 307])('refuses a %i redirect on the guarded DELETE, once', async (status) => {
    const sent: RequestInit[] = [];
    const target = s3Target(
      {
        endpoint: 'https://s3.us-east-1.amazonaws.com',
        bucket: 'mock',
        region: 'us-east-1',
        prefix: '',
        accessKey: 'a',
        secretKey: 's',
      },
      async (_u, init) => {
        sent.push(init!);
        return new Response(null, { status, headers: { Location: 'https://elsewhere.invalid/x' } });
      },
    );
    await expect(target.delete!('x.vcb', undefined, '"e"')).rejects.toThrow('redirect');
    expect(sent.map((i) => [i.method, i.redirect])).toEqual([['DELETE', 'manual']]);
  });
});

describe('s3ListedKeys', () => {
  const ns = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
  const row = '<Contents><Key>a</Key><Size>1</Size></Contents>';
  const done = '<IsTruncated>false</IsTruncated>';
  it('reads a complete answer', () => {
    expect(
      s3ListedKeys(
        `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult ${ns}>${done}${row}</ListBucketResult>`,
      ),
    ).toEqual(['a']);
  });
  it.each([
    ['a marker in a comment', `<ListBucketResult ${ns}><!-- ${done} -->${row}</ListBucketResult>`],
    ['a marker in CDATA', `<ListBucketResult ${ns}><![CDATA[${done}]]>${row}</ListBucketResult>`],
    ['an unclosed root', `<ListBucketResult ${ns}>${done}${row}`],
    ['an unclosed row', `<ListBucketResult ${ns}>${done}<Contents><Key>a</Key></ListBucketResult>`],
    [
      'a nested marker',
      `<ListBucketResult ${ns}><Contents><Key>a</Key>${done}</Contents></ListBucketResult>`,
    ],
    ['another root', `<Error ${ns}>${done}${row}</Error>`],
    ['another namespace', `<ListBucketResult xmlns="urn:x">${done}${row}</ListBucketResult>`],
    ['a row without a key', `<ListBucketResult ${ns}>${done}<Contents/></ListBucketResult>`],
    ['trailing text', `<ListBucketResult ${ns}>${done}${row}</ListBucketResult>x`],
    ['nothing', ''],
  ])('refuses %s', (_label, xml) => {
    expect(s3ListedKeys(xml)).toBeUndefined();
  });
});

describe('status record', () => {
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

  it('validates every field, and fails closed on an unknown version or cleanup state', () => {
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
    expect(parseStatus({ version: 2, at: 1, hash: 'h' })).toEqual({
      version: 1,
      at: 1,
      hash: 'h',
      cleanup: 'pending',
    });
    expect(parseStatus({ version: 1, cleanup: false })).toEqual({ version: 1, cleanup: 'pending' });
  });

  it.each([
    [
      'the last recorded name',
      (name: string): State => ({ name, to: `webdav:${dav.url}`, hash: 'x', at: 1 }),
    ],
    [
      'an unversioned own list',
      (name: string): State => ({ own: { to: `webdav:${dav.url}`, names: [name] } }),
    ],
  ])('%s gives no right to delete; the copy stays with a warning', async (_label, status) => {
    const drive = webdav();
    const name = backupName(date(1), device, '11111111');
    drive.files.set(name, { bytes: await payload(1, 'uncertain owner'), tag: '"old"' });
    const state: State = { [CONFIG_KEY]: cfg, [STATUS_KEY]: status(name) };
    const result = await run(state, drive.target, 2);
    expect(drive.deletes).toEqual([]);
    expect(drive.files.has(name)).toBe(true);
    expect(result.error).toMatch(/^Retention failed: 1 copies that may be this device's/);
    expect(state[STATUS_KEY]).toEqual(result);
    expect(result).toMatchObject({ version: 1 });
    expect(result).not.toHaveProperty('own');
  });

  it('an unchanged run keeps a migrated status', async () => {
    const drive = webdav();
    const state: State = { [CONFIG_KEY]: { ...cfg, interval: 'daily' } };
    const first = await run(state, drive.target, 1);
    const { version: _v, ...unversioned } = first;
    state[STATUS_KEY] = unversioned;
    const next = await run(state, drive.target, 2, 'normal', device, false);
    expect(next).toEqual({ ...first, skipped: true, checkedAt: date(2).getTime() });
  });

  it('a cleanup interrupted for good turns the schedule unhealthy', () => {
    const daily = parseConfig({ interval: 'daily' });
    const pending: BackupStatus = { at: 0, checkedAt: 0, cleanup: 'pending' };
    expect(backupHealth(daily, pending, 60_000)).toBe('ok');
    expect(backupHealth(daily, pending, 21 * 60_000)).toBe('failed');
  });

  it('a pending cleanup survives a failed upload', async () => {
    const state: State = {
      [CONFIG_KEY]: { ...cfg, interval: 'daily' },
      [STATUS_KEY]: { version: 1, at: 1, cleanup: 'pending' },
    };
    const target: BackupTarget = {
      put: async () => {
        throw new Error('offline');
      },
    };
    expect(await run(state, target, 2)).toMatchObject({ cleanup: 'pending', error: 'offline' });
  });
});
