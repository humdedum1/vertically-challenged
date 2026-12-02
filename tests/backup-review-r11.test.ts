import './xml-dom';
// PR #47 review round 11 (item 73): slow or failed later S3 pages, S3 XML decoding, and a
// WebDAV alias that answers with its canonical folder's hrefs without a redirect.
import { afterEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { buildFullBackup } from '../src/backup/snapshot';
import { S3_PAGE_MS, s3Target, webdavTarget } from '../src/backup/targets';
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
const newest = 'vc-backup-20260102-000000-device.vcb';
const bytes = await encode(
  buildFullBackup(
    { settings: DEFAULT_SETTINGS, themes: [], layouts: [], sessions: [], customCss: '.review {}' },
    '1.3.0',
  ),
);
const s3 = {
  endpoint: 'https://fixture.invalid',
  region: 'us-east-1',
  bucket: 'bucket',
  prefix: 'files',
  accessKey: 'dummy',
  secretKey: 'dummy',
};
const dav = { url: 'https://fixture.invalid/alias', user: 'fixture', password: 'dummy' };
const multi = (folder: string, includeFile = true) =>
  new Response(
    '<d:multistatus xmlns:d="DAV:">' +
      `<d:response><d:href>${folder}/</d:href></d:response>` +
      (includeFile ? `<d:response><d:href>${folder}/${first}</d:href></d:response>` : '') +
      '</d:multistatus>',
    { status: 207 },
  );
const listXml = (files: string[], token?: string, truncated = token ? 'true' : 'false') =>
  new Response(
    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      `<IsTruncated>${truncated}</IsTruncated>` +
      (token ? `<NextContinuationToken>${token}</NextContinuationToken>` : '') +
      files.map((name) => `<Contents><Key>files/${name}</Key></Contents>`).join('') +
      '</ListBucketResult>',
  );
const read = async (target: { get?: (n: string) => Promise<Uint8Array> }, name: string) =>
  expect(await decode((await target.get?.(name)) as Uint8Array)).toMatchObject({
    customCss: '.review {}',
  });

it('lists a WebDAV alias that answers with canonical hrefs and reads through the alias', async () => {
  const methods: string[] = [];
  const target = webdavTarget(dav, async (url, init) => {
    const path = new URL(String(url)).pathname;
    methods.push(`${init?.method} ${path}`);
    if (init?.method === 'PROPFIND' && path === '/alias') return multi('/canonical');
    if (init?.method === 'GET' && path === `/alias/${first}`)
      return new Response(bytes as BodyInit);
    return new Response(null, { status: 404 });
  });
  expect(await target.list?.()).toEqual([first]);
  await read(target, first);
  expect(methods).toEqual(['PROPFIND /alias', `GET /alias/${first}`]);
});

it('still refuses an empty listing of another folder', async () => {
  const target = webdavTarget(dav, async () => multi('/canonical', false));
  await expect(target.list?.()).rejects.toThrow('WebDAV listing could not be read');
});

it.each([
  ['another origin', 'https://elsewhere.invalid/canonical'],
  ['a grandchild', '/canonical/sub'],
])('still refuses canonical hrefs from %s', async (_label, other) => {
  const target = webdavTarget(
    dav,
    async () =>
      new Response(
        '<d:multistatus xmlns:d="DAV:">' +
          '<d:response><d:href>/canonical/</d:href></d:response>' +
          `<d:response><d:href>${other}/${first}</d:href></d:response>` +
          '</d:multistatus>',
        { status: 207 },
      ),
  );
  await expect(target.list?.()).rejects.toThrow('WebDAV listing could not be read');
});

it('follows a truncated S3 page whose boolean has XML whitespace', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url) =>
    new URL(String(url)).searchParams.has('continuation-token')
      ? listXml([newest])
      : listXml([first], 'next', '\n  true  \n'),
  );
  expect(await s3Target(s3, fetcher).list?.()).toEqual([first, newest]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  ['hex', 'opaque&#x2B;/=&amp;'],
  ['decimal', 'opaque&#43;/=&#38;'],
  ['named', 'opaque+/=&amp;'],
])('decodes %s character references in an S3 continuation token', async (_label, encoded) => {
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith(newest)) return new Response(bytes as BodyInit);
    const token = u.searchParams.get('continuation-token');
    if (!token) return listXml([first], encoded);
    return token === 'opaque+/=&' ? listXml([newest]) : new Response(null, { status: 400 });
  });
  const target = s3Target(s3, fetcher);
  const warn = vi.fn();
  expect(await target.list?.(warn)).toEqual([first, newest]);
  expect(warn).not.toHaveBeenCalled();
  await read(target, newest);
});

it('gives up on a stalled later S3 page and keeps the backups already listed', async () => {
  // Stands in for AbortSignal.timeout(S3_PAGE_MS) so the test need not wait for it.
  const clock = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
  let nextSignal: AbortSignal | null | undefined;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (!new URL(String(url)).searchParams.has('continuation-token'))
      return listXml([first], 'next');
    nextSignal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  });
  const warn = vi.fn();
  const result = s3Target(s3, fetcher).list?.(warn);
  await vi.waitFor(() => expect(nextSignal).toBe(clock.signal));
  expect(timeout).toHaveBeenCalledWith(S3_PAGE_MS);
  clock.abort(new DOMException('signal timed out', 'TimeoutError'));
  expect(await result).toEqual([first]);
  timeout.mockRestore();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*too long/));
});

it('keeps the backups already listed when a later S3 page fails', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url) =>
    new URL(String(url)).searchParams.has('continuation-token')
      ? new Response(null, { status: 503 })
      : listXml([first], 'next'),
  );
  const warn = vi.fn();
  expect(await s3Target(s3, fetcher).list?.(warn)).toEqual([first]);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*HTTP 503/));
});

it('still fails when the first S3 page fails', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
  await expect(s3Target(s3, fetcher).list?.()).rejects.toThrow('S3 listing failed (HTTP 503)');
});

it('keeps the backups listed before the S3 page cap, with a warning', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith(first)) return new Response(bytes as BodyInit);
    const page = Number(u.searchParams.get('continuation-token') ?? 0);
    const keys = Array.from({ length: 1000 }, (_, i) => `old-${page}-${i}`);
    if (page === 0) keys[0] = first;
    return listXml(page === 100 ? [newest] : keys, page < 100 ? String(page + 1) : undefined);
  });
  const target = s3Target(s3, fetcher);
  const warn = vi.fn();
  const names = await target.list?.(warn);
  expect(names).toContain(first);
  expect(names).not.toContain(newest);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*too many files/));
  expect(fetcher).toHaveBeenCalledTimes(100);
  await read(target, first);
});

it('hands the restore picker earlier S3 pages and the warning', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (url) =>
      new URL(String(url)).searchParams.has('continuation-token')
        ? new Response(null, { status: 503 })
        : listXml([first], 'next'),
    ),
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
  expect(warnings).toEqual([expect.stringMatching(/incomplete/)]);
});
