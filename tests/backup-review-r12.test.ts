import './xml-dom';
// PR #47 review round 12 (item 73): S3 names listed twice, and a WebDAV alias whose canonical
// collection href has no trailing slash.
import { afterEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { buildFullBackup } from '../src/backup/snapshot';
import { s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups } from '../src/sidepanel/panels/settings/full-backup';

vi.mock('wxt/browser', () => ({
  browser: { permissions: { contains: async () => true, request: async () => true } },
}));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));
afterEach(() => {
  vi.unstubAllGlobals();
});

const first = 'vc-backup-20260101-000000-device.vcb';
const second = 'vc-backup-20260102-000000-device.vcb';
const third = 'vc-backup-20260103-000000-device.vcb';
const s3 = {
  endpoint: 'https://fixture.invalid',
  region: 'us-east-1',
  bucket: 'bucket',
  prefix: 'files',
  accessKey: 'dummy',
  secretKey: 'dummy',
};
const listXml = (files: string[], token?: string) =>
  new Response(
    `<ListBucketResult><IsTruncated>${token ? 'true' : 'false'}</IsTruncated>` +
      (token ? `<NextContinuationToken>${token}</NextContinuationToken>` : '') +
      files.map((name) => `<Contents><Key>files/${name}</Key></Contents>`).join('') +
      '</ListBucketResult>',
  );
const page2 = (url: string | URL | Request) =>
  new URL(String(url)).searchParams.has('continuation-token');

it('lists a backup once when S3 repeats its continuation token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async () => listXml([first], 'again')),
  );
  const warnings: string[] = [];
  const cfg = parseConfig({ target: 's3', s3 });
  expect(
    await listRemoteBackups(
      cfg,
      () => true,
      (w) => warnings.push(w),
    ),
  ).toEqual([first]);
  expect(warnings).toEqual([expect.stringMatching(/incomplete.*repeated/)]);
});

it('lists a backup once when S3 pages overlap', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url) =>
    page2(url) ? listXml([second, third]) : listXml([first, second], 'p2'),
  );
  expect(await s3Target(s3, fetcher).list?.()).toEqual([first, second, third]);
  vi.stubGlobal('fetch', fetcher);
  expect(await listRemoteBackups(parseConfig({ target: 's3', s3 }))).toEqual([
    third,
    second,
    first,
  ]);
});

const dav = { url: 'https://fixture.invalid/alias', user: 'fixture', password: 'dummy' };
const typed = (href: string, collection: boolean) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${
    collection ? '<d:collection/>' : ''
  }</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const multi = (...responses: string[]) =>
  new Response(`<d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`, {
    status: 207,
  });

it('lists a WebDAV alias whose typed canonical collection href has no trailing slash', async () => {
  const bytes = await encode(
    buildFullBackup(
      { settings: DEFAULT_SETTINGS, themes: [], layouts: [], sessions: [], customCss: '.r12 {}' },
      '1.3.0',
    ),
  );
  const calls: string[] = [];
  const target = webdavTarget(dav, async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init?.method} ${path}`);
    if (init?.method === 'PROPFIND')
      return multi(typed('/canonical', true), typed(`/canonical/${first}`, false));
    if (init?.method === 'GET' && path === `/alias/${first}`)
      return new Response(bytes as BodyInit);
    return new Response(null, { status: 404 });
  });
  expect(await target.list?.()).toEqual([first]);
  expect(await decode((await target.get?.(first)) as Uint8Array)).toMatchObject({
    customCss: '.r12 {}',
  });
  expect(calls).toEqual(['PROPFIND /alias', `GET /alias/${first}`]);
});

it.each([
  ['a file-typed self href', [typed('/canonical', false), typed(`/canonical/${first}`, false)]],
  ['a grandchild', [typed('/canonical', true), typed(`/canonical/sub/${first}`, false)]],
  [
    'another origin',
    [typed('/canonical', true), typed(`https://elsewhere.invalid/canonical/${first}`, false)],
  ],
])('still refuses a slashless canonical listing with %s', async (_label, responses) => {
  const target = webdavTarget(dav, async () => multi(...responses));
  await expect(target.list?.()).rejects.toThrow('WebDAV listing could not be read');
});
