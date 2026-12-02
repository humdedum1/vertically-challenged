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
const s3Namespace = 'http://s3.amazonaws.com/doc/2006-03-01/';
const prefixedListing = (content: string) =>
  `<s:ListBucketResult xmlns:s="${s3Namespace}" xmlns:a="${s3Namespace}">${content}</s:ListBucketResult>`;
const defaultListing = (content: string) =>
  `<ListBucketResult xmlns="${s3Namespace}" xmlns:a="${s3Namespace}">${content}</ListBucketResult>`;
const alias = (xml: string) => xml.replaceAll(/<(\/?)([A-Z])/g, '<$1a:$2');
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

const legacyKey = `<Key xmlns="">files/${later}</Key>`;
const legacyShapes = [
  ['unqualified bare key', legacyKey],
  ['same-namespace bare key', `<a:Key>files/${later}</a:Key>`],
  ['unqualified row and key', row(later).replace('<Contents>', '<Contents xmlns="">')],
  ['qualified row with unqualified key', `<a:Contents>${legacyKey}</a:Contents>`],
] as const;

for (const [label, root] of [
  ['default', defaultListing],
  ['prefixed', prefixedListing],
] as const) {
  it.each(legacyShapes)(
    `offers a first-page %s under a ${label} S3 root and stops`,
    async (_, legacy) => {
      const { names, tokens, warn } = run(
        () => new Response(root(alias(truncated('unused') + row(first)) + legacy)),
      );
      expect(await names).toEqual([first, later]);
      expect(tokens).toEqual([null]);
      expect(warn).toHaveBeenCalledOnce();
    },
  );

  it.each(legacyShapes)(
    `skips a continuation %s under a ${label} S3 root and warns`,
    async (_, legacy) => {
      const { names, tokens, warn } = run(
        page1,
        () => new Response(root(alias(end + row('neighbor.txt')) + legacy)),
      );
      expect(await names).toEqual([first, 'neighbor.txt']);
      expect(tokens).toEqual([null, 'tok+/=&']);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
    },
  );
}

it('recognizes an all-unqualified legacy body under a prefixed root', async () => {
  const { names, tokens, warn } = run(() => new Response(prefixedListing(end + row(later))));
  expect(await names).toEqual([later]);
  expect(tokens).toEqual([null]);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
});

it.each([
  ['missing', '<Contents/>'],
  ['empty', '<Contents><Key/></Contents>'],
  ['duplicate', `<Contents><Key>files/${later}</Key><Key>files/duplicate.txt</Key></Contents>`],
  ['child-bearing', `<Contents><Key>files/${later}<Extra/></Key></Contents>`],
  ['foreign-only', `<Contents><Key xmlns="urn:foreign">files/${later}</Key></Contents>`],
  ['wrapped', `<Contents><Extra><Key>files/${later}</Key></Extra></Contents>`],
  [
    'crossed',
    `<Contents xmlns=""><a:Key xmlns:a="${s3Namespace}">files/${later}</a:Key></Contents>`,
  ],
  ['mixed', `<Contents><Key>files/${later}</Key>${legacyKey}</Contents>`],
])('skips a recognized row with %s keys and retains valid neighbors', async (_label, bad) => {
  const content = defaultListing(end + row(first) + bad + row('neighbor.txt'));
  for (const earlier of [[], [page1]]) {
    const { names, tokens, warn } = run(...earlier, () => new Response(content));
    expect(await names).toEqual([first, 'neighbor.txt']);
    expect(tokens).toEqual(earlier.length ? [null, 'tok+/=&'] : [null]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
  }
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
  ['nondecimal KeyCount', `<KeyCount>+2</KeyCount>${end}`],
  ['child-bearing KeyCount', `<KeyCount>2<Value/></KeyCount>${end}`],
  ['duplicate KeyCount', `<KeyCount>2</KeyCount><KeyCount>2</KeyCount>${end}`],
  ['missing IsTruncated', ''],
  ['duplicate IsTruncated', end + end],
  [
    'uppercase true',
    '<IsTruncated>TRUE</IsTruncated><NextContinuationToken>unused</NextContinuationToken>',
  ],
  ['uppercase false', '<IsTruncated>False</IsTruncated>'],
  ['non-XML whitespace', '<IsTruncated>\u00a0false</IsTruncated>'],
  ['child-bearing marker', '<IsTruncated>false<Value/></IsTruncated>'],
  ['foreign marker', '<IsTruncated xmlns="urn:foreign">false</IsTruncated>'],
  ['direct text', `${end}junk`],
  [
    'contradictory continuation token',
    `${end}<NextContinuationToken>extra</NextContinuationToken>`,
  ],
  ['a nested final token', `${end}<NextContinuationToken><Value/></NextContinuationToken>`],
  ['a whitespace-only final token', `${end}<NextContinuationToken> \t </NextContinuationToken>`],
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
            '<KeyCount> \t 3 \n</KeyCount>' +
            row(first).replace('</Key>', '<!-- no value --><?ignored value?></Key>') +
            row(first) +
            '<Contents><Key>other/readme.txt</Key></Contents>' +
            '<Extra>' +
            row(later) +
            '</Extra>' +
            '<Contents xmlns="urn:foreign"><Key>files/ignore.vcb</Key></Contents>' +
            `<Contents xmlns="${s3Namespace}"><Key>files/ignore.vcb</Key></Contents>` +
            '<Extra><IsTruncated>true</IsTruncated></Extra>',
        ),
      ),
  );
  expect(await names).toEqual([first]);
  expect(warn).not.toHaveBeenCalled();
});

it('distinguishes an empty final page from usable legacy keys', async () => {
  const empty = run(() => new Response(listing(`${end}<KeyCount>0</KeyCount>`)));
  expect(await empty.names).toEqual([]);
  expect(empty.warn).not.toHaveBeenCalled();

  const legacy = run(() => new Response(listing(`<Key>files/${first}</Key>`)));
  expect(await legacy.names).toEqual([first]);
  expect(legacy.warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
});

it.each([
  ['malformed XML with a valid-looking row', listing(end + row(first) + row('&#1;'))],
  ['an undeclared prefix', listing(`<s3:IsTruncated>true</s3:IsTruncated>${row(first)}`)],
  ['the wrong root', `<html><Key>files/${first}</Key></html>`],
])('rejects a first page with %s and explains local recovery', async (_label, body) => {
  const { names, tokens, warn } = run(() => new Response(body));
  await expect(names).rejects.toThrow(
    /listing.*could not be read.*file browser.*Restore full backup/,
  );
  expect(tokens).toEqual([null]);
  expect(warn).not.toHaveBeenCalled();
});

it('keeps an XML-decoded whitespace-only continuation token literal', async () => {
  const { names, tokens, warn } = run(
    () =>
      new Response(
        listing(
          '<IsTruncated> \ttrue\n</IsTruncated>' +
            '<NextContinuationToken> &#x9; </NextContinuationToken>',
        ),
      ),
    () => new Response(listing(row(later) + end)),
  );
  expect(await names).toEqual([later]);
  expect(tokens).toEqual([null, ' \t ']);
  expect(warn).not.toHaveBeenCalled();
});

it('signs and sends the exact decoded continuation token', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url) =>
    new URL(String(url)).searchParams.has('continuation-token')
      ? new Response(listing(row(later) + end))
      : page1(),
  );
  const target = s3Target(s3, fetcher, () => new Date('2026-01-01T00:00:00Z'));
  expect(await target.list?.()).toEqual([first, later]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [url, init] = fetcher.mock.calls[1] ?? [];
  expect(url).toBe(
    'https://s3.invalid/b/?list-type=2&prefix=files%2F&continuation-token=tok%2B%2F%3D%26',
  );
  expect(new Headers(init?.headers).get('Authorization')).toMatch(
    /Signature=f43b1864dfd998845c39cf2e30f59b7f9c35fb85220c02c5ac95e47fcac10343$/,
  );
});

it.each([
  ['HTTP 206', { status: 206 }],
  ['HTTP 200 with Content-Range', { headers: { 'Content-Range': 'bytes 0-99/200' } }],
  ['HTTP 201', { status: 201 }],
  ['unsupported charset alias', { headers: { 'Content-Type': 'application/xml; charset=utf8' } }],
] as const)('rejects %s as a page failure in either position', async (_label, init) => {
  const partial = () => new Response(listing(end + row(later)), init);
  const firstPage = run(partial);
  await expect(firstPage.names).rejects.toThrow(/file browser.*Restore full backup/);
  expect(firstPage.tokens).toEqual([null]);
  expect(firstPage.warn).not.toHaveBeenCalled();
  const laterPage = run(page1, partial);
  expect(await laterPage.names).toEqual([first]);
  expect(laterPage.tokens).toEqual([null, 'tok+/=&']);
  expect(laterPage.warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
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
