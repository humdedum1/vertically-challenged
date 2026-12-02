import './xml-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { s3Target } from '../src/backup/targets';

const s3 = {
  endpoint: 'https://s3.invalid',
  bucket: 'b',
  region: 'us-east-1',
  accessKey: 'a',
  secretKey: 's',
  prefix: 'files',
};
const first = 'vc-backup-20260101-000000-desktop.vcb';
const later = 'vc-backup-20260102-000000-desktop.vcb';
const row = (name: string) => `<Contents><Key>files/${name}</Key></Contents>`;
const end = '<IsTruncated>false</IsTruncated>';
const truncated = (token: string) =>
  `<IsTruncated>true</IsTruncated><NextContinuationToken>${token}</NextContinuationToken>`;
const listing = (content: string) => `<ListBucketResult>${content}</ListBucketResult>`;
const prefixedListing = (content: string) =>
  `<s:ListBucketResult xmlns:s="http://s3.amazonaws.com/doc/2006-03-01/">${content}</s:ListBucketResult>`;
const page1 = () => new Response(listing(row(first) + truncated('tok&#x2B;/=&amp;')));
const utf16 = (xml: string, littleEndian: boolean) => {
  const text = `\ufeff${xml}`;
  const view = new DataView(new ArrayBuffer(text.length * 2));
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), littleEndian);
  return view.buffer;
};
const run = (...pages: (() => Response)[]) => {
  const tokens: (string | null)[] = [];
  const warn = vi.fn();
  const target = s3Target(s3, async (url, init) => {
    expect(init?.method).toBe('GET');
    tokens.push(new URL(String(url)).searchParams.get('continuation-token'));
    return pages[tokens.length - 1]?.() ?? new Response(null, { status: 503 });
  });
  return { names: target.list?.(warn), tokens, warn };
};
afterEach(() => vi.restoreAllMocks());

it.each(['utf-8', 'utf-16le', 'utf-16be'])(
  'lists a unique page-two backup in %s with prefix, prolog and references',
  async (encoding) => {
    const text = `<?xml version="1.0" encoding="${encoding}"?>\n<!-- S3 --><?fixture check?>
    <s:ListBucketResult xmlns:s="http://s3.amazonaws.com/doc/2006-03-01/">
      <s:KeyCount>1</s:KeyCount><s:IsTruncated>false</s:IsTruncated>
      <s:Contents><s:Key><![CDATA[files/]]>${later.replace('desktop', '&#100;esktop')}</s:Key></s:Contents>
    </s:ListBucketResult>`;
    const { names, tokens, warn } = run(
      page1,
      () =>
        new Response(encoding === 'utf-8' ? text : utf16(text, encoding === 'utf-16le'), {
          headers: { 'Content-Type': `application/xml; charset="${encoding}"` },
        }),
    );
    expect(await names).toEqual([first, later]);
    expect(tokens).toEqual([null, 'tok+/=&']);
    expect(warn).not.toHaveBeenCalled();
  },
);

it('reads AWS default-namespace pages and decodes key references once', async () => {
  const aws = (content: string) =>
    `\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${content}</ListBucketResult>`;
  const { names, tokens, warn } = run(
    () => new Response(aws(row(first) + row('a&amp;amp;b') + truncated('tok&amp;1'))),
    () => new Response(aws(row(later) + end)),
  );
  expect(await names).toEqual([first, 'a&amp;b', later]);
  expect(tokens).toEqual([null, 'tok&1']);
  expect(warn).not.toHaveBeenCalled();
});

it('includes a legacy unqualified key under a prefixed S3 root on page one with a warning', async () => {
  const { names, tokens, warn } = run(
    () =>
      new Response(
        prefixedListing(`<s:IsTruncated>false</s:IsTruncated><Key>files/${first}</Key>`),
      ),
  );
  expect(await names).toEqual([first]);
  expect(tokens).toEqual([null]);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
});

it.each([
  ['unqualified Contents and Key', `<s:IsTruncated>false</s:IsTruncated>${row(first)}`],
  ['all children unqualified', end + row(first)],
  [
    'qualified Contents and unqualified Key',
    `<s:IsTruncated>false</s:IsTruncated><s:Contents><Key>files/${first}</Key></s:Contents>`,
  ],
])('lists first-page legacy S3 rows with %s and warns', async (_label, content) => {
  const { names, tokens, warn } = run(() => new Response(prefixedListing(content)));
  expect(await names).toEqual([first]);
  expect(tokens).toEqual([null]);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
});

it('still ignores an unqualified key under a prefixed S3 root on a continuation page', async () => {
  const { names, tokens, warn } = run(
    page1,
    () =>
      new Response(
        prefixedListing(`<s:IsTruncated>false</s:IsTruncated><Key>files/${later}</Key>`),
      ),
  );
  expect(await names).toEqual([first]);
  expect(tokens).toEqual([null, 'tok+/=&']);
  expect(warn).not.toHaveBeenCalled();
});

it('warns about a legacy nested row on a continuation page without offering it for restore', async () => {
  const { names, tokens, warn } = run(
    page1,
    () => new Response(prefixedListing(`<s:IsTruncated>false</s:IsTruncated>${row(later)}`)),
  );
  expect(await names).toEqual([first]);
  expect(tokens).toEqual([null, 'tok+/=&']);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
});

it.each([
  'application/xml; charset=UTF-8;',
  'application/xml; charset=UTF-8;;',
  'application/xml;; charset=UTF-8;',
  'application/xml; ;',
])('completes an S3 listing with Content-Type %s', async (contentType) => {
  const { names, warn } = run(
    () =>
      new Response(listing(`${end}<KeyCount>1</KeyCount>${row(first)}`), {
        headers: { 'Content-Type': contentType },
      }),
  );
  expect(await names).toEqual([first]);
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  [
    'a malformed comment',
    () => new Response(listing(`<!-- bad -- comment -->${end}${row(later)}`)),
  ],
  [
    'an invalid UTF-8 byte',
    () =>
      new Response(new Uint8Array([...new TextEncoder().encode(listing(end + row(later))), 0xff])),
  ],
  [
    'conflicting charsets',
    () =>
      new Response(`<?xml version="1.0" encoding="UTF-16"?>${listing(end + row(later))}`, {
        headers: { 'Content-Type': 'application/xml; charset=UTF-8' },
      }),
  ],
  [
    'duplicate charsets before a trailing delimiter',
    () =>
      new Response(listing(end + row(later)), {
        headers: { 'Content-Type': 'application/xml; charset=UTF-8; charset=UTF-8;' },
      }),
  ],
  [
    'duplicate charsets separated by an empty parameter',
    () =>
      new Response(listing(end + row(later)), {
        headers: { 'Content-Type': 'application/xml; charset=UTF-8; ; charset=UTF-8;' },
      }),
  ],
  ['a DTD', () => new Response(`<!DOCTYPE ListBucketResult>${listing(end + row(later))}`)],
  ['a forbidden XML reference', () => new Response(listing(end + row(later) + row('&#1;')))],
  ['an uppercase hex reference', () => new Response(listing(end + row('&#X41;')))],
  [
    'a foreign namespace',
    () =>
      new Response(`<ListBucketResult xmlns="urn:foreign">${end}${row(later)}</ListBucketResult>`),
  ],
] as const)('keeps the earlier rows and warns after %s', async (_label, page2) => {
  const { names, tokens, warn } = run(page1, page2);
  expect(await names).toEqual([first]);
  expect(tokens).toEqual([null, 'tok+/=&']);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*could not be read/));
});

it.each([
  ['bad KeyCount', `<KeyCount>1</KeyCount>${end}`],
  ['duplicate KeyCount', `<KeyCount>2</KeyCount><KeyCount>2</KeyCount>${end}`],
  ['missing IsTruncated', ''],
  ['duplicate IsTruncated', end + end],
  [
    'contradictory continuation token',
    `${end}<NextContinuationToken>extra</NextContinuationToken>`,
  ],
  ['a nested final token', `${end}<NextContinuationToken><Value/></NextContinuationToken>`],
  ['duplicate empty final tokens', `${end}<NextContinuationToken/><NextContinuationToken/>`],
  ['a missing continuation token', '<IsTruncated>true</IsTruncated>'],
  ['an empty continuation token', truncated('')],
  [
    'duplicate continuation token',
    `${truncated('true')}<NextContinuationToken>extra</NextContinuationToken>`,
  ],
  ['only a nested marker', `<Extra>${end}</Extra>`],
  ['a standalone Key on a later page', `${end}<Key>files/hidden.vcb</Key>`],
])('keeps validated rows from the current page and warns on %s', async (_label, metadata) => {
  const { names, tokens, warn } = run(
    page1,
    () => new Response(listing(metadata + row(later) + row('notes.txt'))),
  );
  expect(await names).toEqual([first, later, 'notes.txt']);
  expect(tokens).toEqual([null, 'tok+/=&']);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*file browser.*prefix/));
});

it('completes a final page with one empty continuation token', async () => {
  const { names, tokens, warn } = run(
    page1,
    () => new Response(listing(`${end}<NextContinuationToken/>${row(later)}`)),
  );
  expect(await names).toEqual([first, later]);
  expect(tokens).toEqual([null, 'tok+/=&']);
  expect(warn).not.toHaveBeenCalled();
});

it('counts keys before checking the prefix and reads only direct rows and keys in the listing namespace', async () => {
  const { names, warn } = run(
    () =>
      new Response(
        listing(
          end +
            '<KeyCount>2</KeyCount>' +
            row(first) +
            '<Contents><Key>other/readme.txt</Key></Contents>' +
            '<Extra>' +
            row(later) +
            '</Extra>' +
            '<Contents xmlns="urn:foreign"><Key>files/ignore.vcb</Key></Contents>',
        ),
      ),
  );
  expect(await names).toEqual([first]);
  expect(warn).not.toHaveBeenCalled();
});

it('distinguishes an empty final page, usable legacy keys, and a broken first page', async () => {
  const empty = run(() => new Response(listing(`${end}<KeyCount>0</KeyCount>`)));
  expect(await empty.names).toEqual([]);
  expect(empty.warn).not.toHaveBeenCalled();

  const legacy = run(() => new Response(listing(`<Key>files/${first}</Key>`)));
  expect(await legacy.names).toEqual([first]);
  expect(legacy.warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));

  const partlyMalformed = run(() => new Response(listing(end + row(first) + row('&#1;'))));
  expect(await partlyMalformed.names).toContain(first);
  expect(partlyMalformed.warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));

  const broken = run(() => new Response(`<html><Key>files/${first}</Key></html>`));
  await expect(broken.names).rejects.toThrow(/could not be read/);
  expect(broken.warn).not.toHaveBeenCalled();
});

it('aborts a first page that stalls after headers', async () => {
  const clock = new AbortController();
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(clock.signal);
  const started = Promise.withResolvers<void>();
  const cancel = vi.fn();
  const { names } = run(
    () =>
      new Response(
        new ReadableStream({ pull: () => started.resolve(), cancel }, { highWaterMark: 0 }),
      ),
  );
  await started.promise;
  clock.abort(new DOMException('Request timed out', 'TimeoutError'));
  await expect(Promise.race([names, new Promise((r) => setTimeout(r, 250))])).rejects.toThrow(
    /too long/,
  );
  expect(deadline).toHaveBeenCalledWith(20_000);
  expect(cancel).toHaveBeenCalledOnce();
});

it('stops a later page above the byte cap without losing earlier rows', async () => {
  const { names, warn } = run(
    page1,
    () =>
      new Response(listing(end + row(later)), {
        headers: { 'Content-Length': String(16 * 1024 ** 2 + 1) },
      }),
  );
  expect(await names).toEqual([first]);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*too large/));
});

it('uses 60 seconds for the entire listing, and avoids a request after the budget runs out', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const { names, tokens, warn } = run(
    () => {
      now += 20_000;
      return page1();
    },
    () => {
      now += 20_000;
      return new Response(listing(truncated('3') + row(later)));
    },
    () => {
      now += 20_000;
      return new Response(listing(truncated('4')));
    },
  );
  expect(await names).toEqual([first, later]);
  expect(tokens).toEqual([null, 'tok+/=&', '3']);
  expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([20_000, 20_000, 20_000]);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*too long/));
});
