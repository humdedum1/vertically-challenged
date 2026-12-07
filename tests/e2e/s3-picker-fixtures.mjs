// Shared loopback responses for the native Chromium and Firefox restore pickers.
const first = 'vc-backup-20260101-000000-device.vcb';
const second = 'vc-backup-20260102-000000-device.vcb';
const third = 'vc-backup-20260103-000000-device.vcb';
const namespace = 'http://s3.amazonaws.com/doc/2006-03-01/';
const token = 'tok+/=&';
const row = (key) => `<Contents><Key>${key}</Key></Contents>`;
const final = '<IsTruncated>false</IsTruncated>';
const next =
  '<IsTruncated>true</IsTruncated><NextContinuationToken>tok&#x2B;/=&amp;</NextContinuationToken>';
const xml = (content) => `<ListBucketResult>${content}</ListBucketResult>`;
const aws = (content) => `<ListBucketResult xmlns="${namespace}">${content}</ListBucketResult>`;
const aliased = (content) =>
  `<s:ListBucketResult xmlns:s="${namespace}" xmlns:a="${namespace}">` +
  `<a:IsTruncated>false</a:IsTruncated>${content}</s:ListBucketResult>`;
const bare = `<Key>files/${second}</Key>`;
const nested = row(`files/${second}`);
const broken = [
  ['comment', `<!-- a -- b -->${row(`files/${second}`)}`],
  ['reference', row('files/bad&#1;')],
  ['mismatched', `<Contents><Key>files/${second}</Kee></Contents>`],
  ['control in key', row('files/notes\x01.txt')],
  ['control in field', `<Contents><Key>files/${second}</Key><Owner>x\x01</Owner></Contents>`],
];
const cases = [
  [
    'default S3 root with legacy row',
    [aws(final + nested.replace('<Contents>', '<Contents xmlns="">'))],
    [second],
    'partial',
    true,
  ],
  ['prefixed S3 root with legacy row', [aliased(nested)], [second], 'partial', true],
  [
    'bare legacy key on page two',
    [xml(next + row('files/notes.txt')), aliased(bare)],
    [],
    'partial',
  ],
  [
    'nested legacy key on page two',
    [xml(next + row('files/notes.txt')), aliased(nested)],
    [],
    'partial',
  ],
  [
    'ambiguous row with valid neighbors',
    [
      xml(next + row(`files/${first}`)),
      aws(
        final +
          row(`files/${first}`) +
          `<Contents><Key>files/${second}</Key><Key xmlns="">files/${second}</Key></Contents>` +
          row(`files/${third}`) +
          row(`other/${second}`) +
          row('files/notes.vcb'),
      ),
    ],
    [third, first],
    'partial',
  ],
  ...broken.flatMap(([name, content]) => {
    const malformed = xml(final + row(`files/${second}`) + content);
    return [
      [`malformed first page (${name})`, [malformed], [], 'error'],
      [
        `malformed continuation (${name})`,
        [xml(next + row(`files/${third}`)), malformed],
        [third],
        'partial',
      ],
    ];
  }),
  [
    'malformed continuation with no candidates',
    [xml(next + row('files/notes.txt')), xml(final + row(`files/${second}`) + broken[0][1])],
    [],
    'partial',
  ],
];

export const s3PickerCases = cases.map(([name, pages, rows, state, restore]) => ({
  name,
  pages,
  rows,
  state,
  restore,
  tokens: pages.length === 1 ? [null] : [null, token],
}));
