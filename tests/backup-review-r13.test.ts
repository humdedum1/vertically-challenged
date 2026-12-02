import './xml-dom';
// PR #47 review round 13 (item 73): a slashless WebDAV alias whose canonical folder type is
// withheld, and an S3 continuation answered with an unreadable HTTP 200 body.
import { expect, it } from 'vitest';
import { decode, encode } from '../src/backup/codec';
import { buildFullBackup } from '../src/backup/snapshot';
import { s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';

const first = 'vc-backup-20260101-000000-device.vcb';
const dav = { url: 'https://fixture.invalid/alias', user: 'fixture', password: 'dummy' };
const row = (href: string, type: string, status = 200) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${type}</d:resourcetype>` +
  `</d:prop><d:status>HTTP/1.1 ${status} Result</d:status></d:propstat></d:response>`;
const multi = (...rows: string[]) =>
  new Response(`<d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`, { status: 207 });
const untypedSelf = row('/canonical', '', 404);

const hrefOnly = (href: string) => `<d:response><d:href>${href}</d:href></d:response>`;

it.each([
  ['a withheld canonical folder type', [untypedSelf, row(`/canonical/${first}`, '')]],
  [
    'an invalid UTF-8 sibling',
    [hrefOnly('/canonical'), hrefOnly(`/canonical/${first}`), hrefOnly('/canonical/ui-%FF.txt')],
  ],
])('lists and restores a slashless WebDAV alias with %s', async (_label, rows) => {
  const bytes = await encode(
    buildFullBackup(
      { settings: DEFAULT_SETTINGS, themes: [], layouts: [], sessions: [], customCss: '.r13 {}' },
      '1.3.0',
    ),
  );
  const calls: string[] = [];
  const target = webdavTarget(dav, async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init?.method} ${path}`);
    if (init?.method === 'PROPFIND') return multi(...rows);
    if (init?.method === 'GET' && path === `/alias/${first}`)
      return new Response(bytes as BodyInit);
    return new Response(null, { status: 404 });
  });
  expect(await target.list?.()).toEqual([first]);
  expect(await decode((await target.get?.(first)) as Uint8Array)).toMatchObject({
    customCss: '.r13 {}',
  });
  expect(calls).toEqual(['PROPFIND /alias', `GET /alias/${first}`]);
});

it.each([
  ['a file-typed self', [row('/canonical', ''), row(`/canonical/${first}`, '')]],
  ['a grandchild', [untypedSelf, row(`/canonical/sub/${first}`, '')]],
  ['another origin', [untypedSelf, row(`https://elsewhere.invalid/canonical/${first}`, '')]],
  [
    'a foreign sibling beside a valid backup',
    [
      untypedSelf,
      row(`/canonical/${first}`, ''),
      row('https://elsewhere.invalid/canonical/note', ''),
    ],
  ],
  [
    'a second untyped folder',
    [untypedSelf, row('/other', '', 404), row(`/canonical/${first}`, '')],
  ],
])('still refuses an untyped slashless alias listing with %s', async (_label, rows) => {
  const target = webdavTarget(dav, async () => multi(...rows));
  await expect(target.list?.()).rejects.toThrow('WebDAV listing could not be read');
});

const s3 = {
  endpoint: 'https://fixture.invalid',
  region: 'us-east-1',
  bucket: 'bucket',
  prefix: 'files',
  accessKey: 'dummy',
  secretKey: 'dummy',
};
const page1 = (name: string) =>
  `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>p2</NextContinuationToken>` +
  `<Contents><Key>files/${name}</Key></Contents></ListBucketResult>`;

it.each([
  ['an interrupted body', '<ListBucketResult><IsTrunc'],
  ['no truncation marker', '<ListBucketResult></ListBucketResult>'],
  [
    'an unknown truncation marker',
    '<ListBucketResult><IsTruncated>maybe</IsTruncated></ListBucketResult>',
  ],
  ['a foreign document', '<html><body>Signed out</body></html>'],
  [
    'mismatched tags',
    '<ListBucketResult><IsTruncated>false</IsTruncated><Contents></ListBucketResult>',
  ],
  [
    'a truncation marker inside a comment',
    '<ListBucketResult><!-- <IsTruncated>false</IsTruncated> --></ListBucketResult>',
  ],
  ...['&#1;', '&#xD800;', '\u0001'].map(
    (character) =>
      [
        `an invalid XML character (${JSON.stringify(character)})`,
        `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>other/${character}</Key></Contents></ListBucketResult>`,
      ] as const,
  ),
] as const)(
  'keeps earlier S3 results and warns when a later 200 page has %s',
  async (_label, body) => {
    for (const name of ['notes.txt', first]) {
      const urls: string[] = [];
      const warnings: string[] = [];
      const t = s3Target(s3, async (url) => {
        urls.push(String(url));
        return new Response(urls.length === 1 ? page1(name) : body);
      });
      const names = await t.list?.((w) => warnings.push(w));
      expect(names).toEqual([name]);
      expect(urls).toHaveLength(2);
      expect(warnings).toEqual([expect.stringMatching(/incomplete.*could not be read/)]);
    }
  },
);

it.each(['notes.txt', first])('keeps a prefixed S3 continuation key after %s', async (name) => {
  const later = 'vc-backup-20260102-000000-device.vcb';
  const page2 =
    '<s:ListBucketResult xmlns:s="http://s3.amazonaws.com/doc/2006-03-01/">' +
    `<s:IsTruncated>false</s:IsTruncated><s:Contents><s:Key>files/${later}</s:Key></s:Contents></s:ListBucketResult>`;
  const tokens: (string | null)[] = [];
  const warnings: string[] = [];
  const target = s3Target(s3, async (url) => {
    const token = new URL(String(url)).searchParams.get('continuation-token');
    tokens.push(token);
    return new Response(token === 'p2' ? page2 : page1(name));
  });
  expect(await target.list?.((warning) => warnings.push(warning))).toEqual([name, later]);
  expect(tokens).toEqual([null, 'p2']);
  expect(warnings).toEqual([]);
});

it('warns at the first malformed S3 continuation even when it names another malformed page', async () => {
  const pages = new Map([
    [null, page1('notes.txt')],
    [
      'p2',
      '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>p3</NextContinuationToken><Contents></ListBucketResult>',
    ],
    ['p3', '<ListBucketResult><!-- <IsTruncated>false</IsTruncated> --></ListBucketResult>'],
  ]);
  const tokens: (string | null)[] = [];
  const warnings: string[] = [];
  const t = s3Target(s3, async (url) => {
    const token = new URL(String(url)).searchParams.get('continuation-token');
    tokens.push(token);
    return new Response(pages.get(token));
  });
  expect(await t.list?.((w) => warnings.push(w))).toEqual(['notes.txt']);
  expect(warnings).toEqual([expect.stringMatching(/incomplete.*could not be read/)]);
  expect(tokens).toEqual([null, 'p2']);
});
