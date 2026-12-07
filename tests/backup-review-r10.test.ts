import './xml-dom';
// PR #47 review round 10 (item 73): WebDAV prolog comments before a bare DOCTYPE, OxiCloud
// restore after a drive layout change, and S3 listings past the first 1,000 keys.
import { afterEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { backupName } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups, openRemoteBackup } from '../src/sidepanel/panels/settings/full-backup';

vi.mock('wxt/browser', () => ({
  browser: { permissions: { contains: async () => true, request: async () => true } },
}));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));
afterEach(() => vi.unstubAllGlobals());

const date = new Date('2026-01-02T00:00:00Z');
const name = backupName(date, 'device');
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const fixture = (text = 'fixture') => encode(buildFullBackup(parts(text), '1.3.0', date));
const collection = '<d:resourcetype><d:collection/></d:resourcetype>';
const file = '<d:resourcetype/>';
const row = (href: string, props: string) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop>` +
  '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
const document = (body: string, prolog = '') =>
  `${prolog}<d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`;
const dav = { url: 'https://fixture.invalid/backups', user: 'fixture', password: 'fixture' };

it.each([
  ['simple bare DOCTYPE', '<?xml version="1.0"?><!DOCTYPE d:multistatus>'],
  ['comment before bare DOCTYPE', '<?xml version="1.0"?><!-- DAV --><!DOCTYPE d:multistatus>'],
  ['PI before bare DOCTYPE', '<?xml version="1.0"?><?trace on?><!DOCTYPE d:multistatus>'],
  ['comment after bare DOCTYPE', '<?xml version="1.0"?><!DOCTYPE d:multistatus><!-- DAV -->'],
])('restores a typed DAV backup with %s', async (_label, prolog) => {
  const xml = document(row('/backups/', collection) + row(`/backups/${name}`, file), prolog);
  const bytes = await fixture();
  const fetcher: typeof fetch = async (url, init) => {
    if (init?.method === 'PROPFIND') return new Response(xml, { status: 207 });
    expect(new URL(String(url)).pathname).toBe(`/backups/${name}`);
    return new Response(bytes as BodyInit);
  };
  const t = webdavTarget(dav, fetcher);
  expect(await t.list?.()).toEqual([name]);
  expect(await decode((await t.get?.(name)) as Uint8Array)).toMatchObject({ customCss: 'fixture' });
});

it.each([
  ['a second DOCTYPE', '<!DOCTYPE d:multistatus><!DOCTYPE d:multistatus>'],
  ['a DOCTYPE with an internal subset', '<!-- c --><!DOCTYPE d:multistatus [<!ENTITY x "y">]>'],
  ['a DOCTYPE with an external ID', '<!-- c --><!DOCTYPE d:multistatus SYSTEM "x.dtd">'],
])('still refuses %s', async (_label, prolog) => {
  const fetcher: typeof fetch = async () =>
    new Response(document(row('/backups/', collection), prolog), { status: 207 });
  await expect(webdavTarget(dav, fetcher).list?.()).rejects.toThrow(/could not be read/);
});

it('refuses a DOCTYPE after the root element', async () => {
  const fetcher: typeof fetch = async () =>
    new Response(`${document(row('/backups/', collection))}<!DOCTYPE d:multistatus>`, {
      status: 207,
    });
  await expect(webdavTarget(dav, fetcher).list?.()).rejects.toThrow(/could not be read/);
});

it('checks OxiCloud routing again when a user opens an earlier listing', async () => {
  const cfg = parseConfig({
    target: 'oxicloud',
    oxicloud: {
      server: 'https://fixture.invalid',
      user: 'fixture',
      password: 'fixture',
      folder: 'Backups',
    },
  });
  const other = await fixture('different drive');
  let changed = false;
  const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/webdav/@drive/') {
      const etag = changed ? '"different"' : '"root"';
      return new Response(document(row(path, `${collection}<d:getetag>${etag}</d:getetag>`)), {
        status: 207,
      });
    }
    if (path === '/webdav/') {
      return new Response(
        document(row(path, `${collection}<d:displayname>Personal</d:displayname>`)),
        { status: 207 },
      );
    }
    if (init?.method === 'PROPFIND' && path === '/webdav/Backups') {
      return new Response(document(row(path, collection) + row(`${path}/${name}`, file)), {
        status: 207,
      });
    }
    expect(path).toBe(`/webdav/Backups/${name}`);
    return new Response(other as BodyInit);
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await listRemoteBackups(cfg)).toEqual([name]);
  changed = true;
  // The picker passes the same saved config object it listed with.
  await expect(openRemoteBackup(cfg, name, '')).rejects.toThrow('drive layout');
});

const s3 = {
  endpoint: 'https://fixture.invalid',
  region: 'us-east-1',
  bucket: 'bucket',
  prefix: 'profile',
  accessKey: 'dummy',
  secretKey: 'dummy',
};
const keys = (n: number) =>
  Array.from({ length: n }, (_, i) => `profile/${String(i).padStart(6, '0')}.vcb`);
const s3Lister = (all: string[]) =>
  vi.fn<typeof fetch>(async (url) => {
    const params = new URL(String(url)).searchParams;
    const start = Number(params.get('continuation-token') ?? 0);
    const page = all.slice(start, start + 1000);
    const more = start + 1000 < all.length;
    return new Response(
      `<ListBucketResult><IsTruncated>${more}</IsTruncated>` +
        (more ? `<NextContinuationToken>${start + 1000}</NextContinuationToken>` : '') +
        page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('') +
        '</ListBucketResult>',
    );
  });

it('follows S3 continuation tokens past the first 1,000 keys', async () => {
  const fetcher = s3Lister(keys(2500));
  const listed = await s3Target(s3, fetcher).list?.();
  expect(listed).toHaveLength(2500);
  expect(listed?.at(-1)).toBe('002499.vcb');
  expect(fetcher).toHaveBeenCalledTimes(3);
});

// Round 11: a repeated token or a cut-short listing keeps the backups already listed, with a warning.
it('stops at a repeated S3 continuation token and keeps the listed names', async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response(
        '<ListBucketResult><IsTruncated>true</IsTruncated>' +
          '<NextContinuationToken>again</NextContinuationToken>' +
          '<Contents><Key>profile/a.vcb</Key></Contents></ListBucketResult>',
      ),
  );
  const warn = vi.fn();
  expect(await s3Target(s3, fetcher).list?.(warn)).toEqual(['a.vcb']);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*repeated/));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('warns about a truncated S3 listing without a continuation token', async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response(
        '<ListBucketResult><IsTruncated>true</IsTruncated>' +
          '<Contents><Key>profile/a.vcb</Key></Contents></ListBucketResult>',
      ),
  );
  const warn = vi.fn();
  expect(await s3Target(s3, fetcher).list?.(warn)).toEqual(['a.vcb']);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*cut short/));
});
