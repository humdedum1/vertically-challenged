import './xml-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { makeTarget } from '../src/backup/make-target';
import { sha256Hex, signRequest } from '../src/backup/sigv4';
import { oxicloudUrl, s3Target, webdavTarget } from '../src/backup/targets';

describe('sigv4', () => {
  it('matches the AWS documentation example (GET object with Range)', async () => {
    const h = await signRequest({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      region: 'us-east-1',
      accessKey: 'AKIAIOSFODNN7EXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      payloadHash: await sha256Hex(''),
      date: new Date('2013-05-24T00:00:00Z'),
      headers: { range: 'bytes=0-9' },
    });
    expect(h.Authorization).toContain(
      'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(h.Authorization).toContain('SignedHeaders=host;range;x-amz-content-sha256;x-amz-date');
  });
});

const { contains } = vi.hoisted(() => ({ contains: vi.fn() }));
vi.mock('wxt/browser', () => ({ browser: { permissions: { contains } } }));
afterEach(() => vi.unstubAllGlobals());

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect?: RequestRedirect;
  credentials?: RequestCredentials;
  body?: unknown;
};
function fake(responses: (call: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const call = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      redirect: init.redirect,
      credentials: init.credentials,
      body: init.body,
    };
    calls.push(call);
    return responses(call);
  }) as unknown as typeof fetch;
  return { calls, f };
}

const xmlType = { 'Content-Type': 'application/xml; charset=utf-8' };
const davXml = (body: BodyInit, headers: HeadersInit = xmlType) =>
  new Response(body, { status: 207, headers });
const multistatus = (...entries: string[]) =>
  davXml(`<d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`);
const davEntry = (href: string, properties: string, status = 200) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop>` +
  `<d:status>HTTP/1.1 ${status} Result</d:status></d:propstat></d:response>`;
const fileType = '<d:resourcetype/>';
const folderType = '<d:resourcetype><d:collection/></d:resourcetype>';

describe('webdav', () => {
  const cfg = { url: 'https://cloud.example/dav/Backups/', user: 'me', password: 'pw' };

  it('uploads with basic auth and creates the folder when missing', async () => {
    let first = true;
    const { calls, f } = fake((c) => {
      if (c.method === 'PUT' && first) {
        first = false;
        return new Response('', { status: 409 });
      }
      return new Response('', { status: 201 });
    });
    await webdavTarget(cfg, f).put('vc-backup-1.vcb', new Uint8Array([1]));
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'MKCOL', 'PUT']);
    expect(calls[0]?.url).toBe('https://cloud.example/dav/Backups/vc-backup-1.vcb');
    expect(calls[0]?.headers.Authorization).toBe(`Basic ${btoa('me:pw')}`);
  });

  it('lists file names from a PROPFIND response and reports HTTP errors without secrets', async () => {
    const t = webdavTarget(
      cfg,
      fake(() =>
        multistatus(
          davEntry('/dav/Backups/', folderType),
          davEntry('/dav/Backups/vc-backup-1%20x.vcb', fileType),
        ),
      ).f,
    );
    expect(await t.list?.()).toContain('vc-backup-1 x.vcb');
    const bad = webdavTarget(cfg, fake(() => new Response('', { status: 401 })).f);
    await expect(bad.put('a', new Uint8Array())).rejects.toThrow('WebDAV upload failed (HTTP 401)');
  });

  it.each(['/dav/Backups', '/dav/Backups/'])('lists an empty collection at %s', async (href) => {
    const t = webdavTarget(cfg, fake(() => multistatus(davEntry(href, folderType))).f);
    await expect(t.list?.()).resolves.toEqual([]);
  });

  it('lists files from a Nextcloud-shaped multistatus with split propstats', async () => {
    const url = 'https://cloud.example/remote.php/dav/files/me/My%20Backups';
    const name = 'vc-backup-20260101-000000-café.vcb';
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">
        ${davEntry('/remote.php/dav/files/me/My%20Backups/', folderType)}
        <d:response>
          <d:href>/remote.php/dav/files/me/My%20Backups/vc-backup-20260101-000000-caf%C3%A9.vcb</d:href>
          <d:propstat><d:prop><d:resourcetype/><s:size>1234</s:size></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
          </d:propstat>
          <d:propstat><d:prop><d:getetag/></d:prop>
            <d:status>HTTP/1.1 404 Not Found</d:status>
          </d:propstat>
        </d:response>
      </d:multistatus>`;
    const t = webdavTarget({ ...cfg, url }, fake(() => new Response(xml, { status: 207 })).f);
    await expect(t.list?.()).resolves.toEqual([name]);
  });

  it('lists files from an Apache-shaped multistatus with harmless XML text variation', async () => {
    const name = 'vc-backup-20260101-000000.vcb';
    const xml = ` \n<?xml version="1.0" encoding="utf-8"?>
      <multistatus xmlns="DAV:">
        <response>
          <href>/dav/Backups/</href>
          <propstat><prop><resourcetype><collection/></resourcetype></prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
        <response>
          <href>https://cloud.example/dav/Backups/<![CDATA[vc-backup-20260101-000000]]>&#46;vcb</href>
          <propstat><prop><resourcetype></resourcetype></prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
      </multistatus>`;
    const t = webdavTarget(cfg, fake(() => new Response(xml, { status: 207 })).f);
    await expect(t.list?.()).resolves.toEqual([name]);
  });

  const folder = davEntry('/dav/Backups/', folderType);
  const sample = '/dav/Backups/vc-backup-20260101-000000.vcb';
  it.each([
    ['a successful HTTP response without multistatus', () => new Response('<html/>')],
    ['malformed XML', () => new Response('<d:multistatus', { status: 207 })],
    ['an empty multistatus', () => multistatus()],
    ['a listing for another folder', () => multistatus(davEntry('/dav/Other/', folderType))],
    [
      'foreign-origin entries',
      () => multistatus(folder, davEntry(`https://other.example${sample}`, fileType)),
    ],
    [
      'an ambiguous file',
      () => multistatus(folder, davEntry(sample, fileType), davEntry(sample, folderType)),
    ],
    ['a response with no href', () => multistatus(folder, davEntry('', fileType))],
    [
      'a body that cannot be read',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('Connection closed before the body arrived'));
            },
          }),
          { status: 207 },
        ),
    ],
  ] as const)('reports an unreadable listing for %s', async (_label, response) => {
    const t = webdavTarget(cfg, fake(response).f);
    await expect(t.list?.()).rejects.toThrow('WebDAV listing could not be read');
  });

  const untyped = 'vc-backup-20260104-000000-laptop.vcb';
  const typed = 'vc-backup-20260101-000000-laptop.vcb';
  const at = (n: string) => `/dav/Backups/${n}`;
  it.each([
    ['denied', davEntry(at(untyped), fileType, 403)],
    ['not found', davEntry(at(untyped), fileType, 404)],
    ['omitted', davEntry(at(untyped), '')],
  ])('offers a direct backup whose type is %s for restore', async (_l, row) => {
    const { f } = fake((c) =>
      c.method === 'GET'
        ? new Response('bytes')
        : multistatus(folder, row, davEntry(at(typed), fileType)),
    );
    const t = webdavTarget(cfg, f);
    expect((await t.list?.())?.sort()).toEqual([typed, untyped]);
    expect(new TextDecoder().decode(await t.get?.(untyped))).toBe('bytes');
    const only = webdavTarget(cfg, fake(() => multistatus(folder, row)).f);
    expect(await only.list?.()).toEqual([untyped]);
  });

  it.each([
    ['a known collection', davEntry(at(untyped), folderType)],
    ['a denied collection type', davEntry(at(untyped), folderType, 403)],
    ['an unknown type', davEntry(at(untyped), '<d:resourcetype><d:other/></d:resourcetype>')],
    ['a trailing slash', davEntry(`${at(untyped)}/`, '')],
    ['a nested path', davEntry(`/dav/Backups/sub/${untyped}`, '')],
    ['another folder', davEntry(`/dav/Other/${untyped}`, '')],
    ['another origin', davEntry(`https://other.example${at(untyped)}`, '')],
    ['an escaped separator', davEntry(`/dav/Backups/sub%2F${untyped}`, '')],
    ['a query', davEntry(`${at(untyped)}?v=1`, '')],
    ['another name', davEntry(at('notes.txt'), '')],
    ['a duplicate', davEntry(at(untyped), '') + davEntry(at(untyped), '')],
    ['a duplicate collection', davEntry(at(untyped), '') + davEntry(at(untyped), folderType)],
    [
      'a response-level error',
      `<d:response><d:href>${at(untyped)}</d:href><d:status>HTTP/1.1 404 Gone</d:status></d:response>`,
    ],
  ])('does not offer %s for restore', async (_label, row) => {
    const one = webdavTarget(
      cfg,
      fake(() => multistatus(folder, row, davEntry(at(typed), fileType))).f,
    );
    expect(await one.list?.()).toEqual([typed]);
  });

  const name = 'vc-backup-20260101-000000.vcb';
  const href = `/dav/Backups/${name}`;

  const etag = '<d:getetag>"e1"</d:getetag>';
  const ok = (props: string, status = 200) =>
    `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 ${status} X</d:status></d:propstat>`;
  const row = (at: string, ...stats: string[]) =>
    `<d:response><d:href>${at}</d:href>${stats.join('')}</d:response>`;

  // Depth-zero href identity: only XML whitespace around the text is formatting.
  const nbsp = ' ';

  // Status lines must be valid HTTP (RFC 9112 §4) and the document legal XML 1.0 (§2.2).
  const extra = (status: string) =>
    `<d:propstat><d:prop><d:getlastmodified/></d:prop><d:status>${status}</d:status></d:propstat>`;

  it('keeps depth-one restore listings unchanged for the same text', async () => {
    const listing = multistatus(
      davEntry('/dav/Backups/', folderType),
      row(` ${href}${nbsp}`, ok(fileType), extra('HTTP/1.1 404 Not\u007fFound&#1;')),
    );
    const t = webdavTarget(cfg, fake(() => listing).f);
    await expect(t.list?.()).resolves.toEqual([name]);
  });

  // Depth-zero XML lexing: markup whitespace is only space, TAB, CR and LF (XML 1.0 §2.3), and text
  // outside the document element must be raw whitespace, never a character reference (§2.1, §2.8).
  const body = (decl = '', before = '', after = '') =>
    `${decl}${before}<d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href>` +
    `${ok(fileType)}${ok(etag)}${extra('HTTP/1.1 404 Not Found')}</d:response></d:multistatus>${after}`;
  const lexical: [string, string][] = [
    ['an NBSP in the status start tag', body().replace('<d:status>', '<d:status >')],
    ['an em space in the status end tag', body().replace('</d:status>', '</d:status >')],
    ['an em space in the href end tag', body().replace('</d:href>', '</d:href >')],
    ['an NBSP before the namespace declaration', body().replace(' xmlns:d', ' xmlns:d')],
    ['an em space before the root', body('', ' ')],
    ['a reference to a space before the root', body('', '&#32;')],
    ['a reference to a newline after the root', body('', '', '&#10;')],
    ['an NBSP in the XML declaration', body('<?xml version="1.0"?>')],
  ];

  it.each(lexical)('keeps depth-one restore listings for %s', async (_label, text) => {
    const t = webdavTarget(cfg, fake(() => new Response(text, { status: 207 })).f);
    await expect(t.list?.()).resolves.toEqual([name]);
  });

  // Bytes, media-type charsets and declarations that may disagree (XML 1.0 §4.3.3, RFC 7303 §3.2).
  const utf8 = (text: string, bom = false) =>
    new Uint8Array([...(bom ? [0xef, 0xbb, 0xbf] : []), ...new TextEncoder().encode(text)]);
  const units = (text: string) => [0xfeff, ...[...text].map((ch) => ch.charCodeAt(0))];
  const utf16 = (text: string, le: boolean) =>
    new Uint8Array(units(text).flatMap((u) => (le ? [u & 0xff, u >> 8] : [u >> 8, u & 0xff])));
  const utf32 = (le: boolean) =>
    new Uint8Array(
      units(body()).flatMap((u) => (le ? [u & 0xff, u >> 8, 0, 0] : [0, 0, u >> 8, u & 0xff])),
    );
  const decl = (encoding: string) => body(`<?xml version="1.0" encoding="${encoding}"?>`);
  const type = (params: string, media = 'application/xml') => ({
    'Content-Type': `${media}${params}`,
  });

  const unproven: [string, Uint8Array<ArrayBuffer>, HeadersInit][] = [
    ['no media type', utf8(body()), {}],
    ['a non-XML media type', utf8(body()), type('; charset=utf-8', 'text/plain')],
    ['a Latin-1 charset', utf8(body()), type('; charset=iso-8859-1')],
    ['an ASCII charset', utf8(body()), type('; charset=us-ascii')],
    ['an unregistered UTF-8 alias', utf8(body()), type('; charset=utf8')],
    ['a UTF-16 charset on UTF-8 bytes', utf8(body()), type('; charset=utf-16')],
    ['a UTF-16 charset on a UTF-8 BOM', utf8(body(), true), type('; charset=utf-16')],
    ['a duplicate charset', utf8(body()), type('; charset=utf-8; charset=utf-8')],
    ['an empty quoted charset', utf8(body()), type('; charset=""')],
    ['an unterminated quoted charset', utf8(body()), type('; charset="utf-8')],
    ['a charset with trailing text', utf8(body()), type('; charset=utf-8 x')],
    ['a charset without a value', utf8(body()), type('; charset')],
    ['two combined media types', utf8(body()), type(', text/xml; charset=utf-8')],
    ['a Latin-1 declaration', utf8(decl('ISO-8859-1')), type('; charset=utf-8')],
    ['a UTF-16 declaration on UTF-8 bytes', utf8(decl('UTF-16')), type('')],
    ['a UTF-8 charset on UTF-16 bytes', utf16(body(), true), type('; charset=utf-8')],
    ['a UTF-8 declaration on UTF-16 bytes', utf16(decl('UTF-8'), false), type('')],
    ['a byte-order charset with a BOM', utf16(body(), true), type('; charset=utf-16le')],
    ['a byte-order declaration with a BOM', utf16(decl('UTF-16LE'), true), type('')],
    ['a UTF-32LE BOM', utf32(true), type('')],
    ['a UTF-32BE BOM', utf32(false), type('')],
  ];

  // Depth-one reads decode by BOM as before and ignore the labels.
  it.each(unproven.slice(0, -2))(
    'keeps depth-one restore listings with %s',
    async (_label, bytes, headers) => {
      const t = webdavTarget(cfg, fake(() => davXml(bytes, headers)).f);
      await expect(t.list?.()).resolves.toEqual([name]);
    },
  );

  it.each([
    ['UTF-16LE', 'utf-16le'],
    ['UTF-16BE', 'utf-16be'],
  ] as const)('reads a %s multistatus marked by its byte order mark', async (_label, enc) => {
    const xml = `<?xml version="1.0" encoding="UTF-16"?><d:multistatus xmlns:d="DAV:">${davEntry(
      '/dav/Backups/',
      folderType,
    )}${davEntry('/dav/Backups/vc-backup-20260101-000000-café.vcb', fileType)}</d:multistatus>`;
    const units = [...xml].map((ch) => ch.charCodeAt(0));
    const bytes = new Uint8Array(2 + units.length * 2);
    const view = new DataView(bytes.buffer);
    for (const [i, u] of [0xfeff, ...units].entries()) view.setUint16(i * 2, u, enc === 'utf-16le');
    const t = webdavTarget(cfg, fake(() => new Response(bytes, { status: 207 })).f);
    await expect(t.list?.()).resolves.toEqual(['vc-backup-20260101-000000-café.vcb']);
    // A lone high surrogate is invalid UTF-16 and must still fail closed.
    view.setUint16(bytes.length - 2, 0xd800, enc === 'utf-16le');
    const bad = webdavTarget(cfg, fake(() => new Response(bytes, { status: 207 })).f);
    await expect(bad.list?.()).rejects.toThrow('WebDAV listing could not be read');
  });

  const listing = (prolog: string) =>
    `<?xml version="1.0"?>${prolog}<d:multistatus xmlns:d="DAV:">${davEntry('/dav/Backups/', folderType)}${davEntry(sample, fileType)}</d:multistatus>`;
  it('ignores well-formed processing instructions', async () => {
    const xml = listing('<?xml-stylesheet type="text/xsl" href="dav.xsl"?>\n<?pi?>').replace(
      '</d:response>',
      '<?trace on?></d:response>',
    );
    const t = webdavTarget(cfg, fake(() => new Response(xml, { status: 207 })).f);
    await expect(t.list?.()).resolves.toEqual(['vc-backup-20260101-000000.vcb']);
  });

  it.each(['présentation mode="x"', '데이터', 'ns:pi·v2', 'x\u{10000}', 'xml-model', 'XMLish'])(
    'accepts the XML Name processing-instruction target <?%s?>',
    async (pi) => {
      const t = webdavTarget(
        cfg,
        fake(() => new Response(listing(`<?${pi}?>`), { status: 207 })).f,
      );
      await expect(t.list?.()).resolves.toEqual(['vc-backup-20260101-000000.vcb']);
    },
  );

  it.each([
    ['a reserved target in another case', '<?XmL version="1.0"?>'],
    ['a target starting with a digit', '<?1pi?>'],
    ['a target starting with a combining mark', '<?\u0301pi?>'],
    ['a target followed by a non-XML space', '<?pi\u00a0data?>'],
    ['an unterminated processing instruction', '<?xml-stylesheet href="dav.xsl"'],
    ['a second XML declaration', '<?xml version="1.0"?>'],
    ['a processing instruction without a target', '<? x?>'],
  ])('rejects %s', async (_label, prolog) => {
    const t = webdavTarget(cfg, fake(() => new Response(listing(prolog), { status: 207 })).f);
    await expect(t.list?.()).rejects.toThrow('WebDAV listing could not be read');
  });
});

describe('oxicloud', () => {
  const cfg = { server: 'https://oxi.example', user: 'me', password: 'pw', folder: 'Backups' };

  it("builds the URL inside the signed-in user's own drive", () => {
    expect(oxicloudUrl(cfg)).toBe('https://oxi.example/webdav/Backups');
    expect(oxicloudUrl({ ...cfg, folder: '/My files/Backups/' })).toBe(
      'https://oxi.example/webdav/My%20files/Backups',
    );
  });

  it('keeps URL punctuation in a folder name', () => {
    expect(oxicloudUrl({ ...cfg, folder: 'a?b#c' })).toBe('https://oxi.example/webdav/a%3Fb%23c');
  });

  it.each(['/', 'Backups/./Weekly', 'Backups/../Weekly', '@drive/Team', '%40drive/Team'])(
    'refuses unsupported folder %s before transport',
    (folder) => expect(() => oxicloudUrl({ ...cfg, folder })).toThrow(/personal drive/),
  );

  const configuredTarget = (folder = cfg.folder) =>
    makeTarget(parseConfig({ target: 'oxicloud', oxicloud: { ...cfg, folder } }), () => {
      throw new Error('Unexpected Downloads target');
    });
  const route = (c: Call) => {
    if (c.url.endsWith('/webdav/@drive/')) {
      return multistatus(
        davEntry('/webdav/%40drive/', `${folderType}<d:getetag>&quot;root&quot;</d:getetag>`),
      );
    }
    return multistatus(
      davEntry('/webdav/', `${folderType}<d:displayname>Personal</d:displayname>`),
    );
  };

  it('confirms personal-drive routing, then uploads and reads from the configured folder', async () => {
    const name = 'vc-backup-20260101-000000.vcb';
    const { f, calls } = fake((c) => {
      if (c.method === 'PROPFIND') return route(c);
      if (c.method === 'GET') return new Response(new Uint8Array([7]));
      return new Response(null, { status: 201 });
    });
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    const t = configuredTarget();
    await t.put(name, new Uint8Array([7]));
    expect(await t.get?.(name)).toEqual(new Uint8Array([7]));
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['PROPFIND', 'https://oxi.example/webdav/@drive/'],
      ['PROPFIND', 'https://oxi.example/webdav/'],
      ['PUT', `https://oxi.example/webdav/Backups/${name}`],
      ['GET', `https://oxi.example/webdav/Backups/${name}`],
    ]);
    expect(calls.every((c) => c.credentials === 'omit')).toBe(true);
    expect(contains).toHaveBeenCalledWith({ origins: ['https://oxi.example/*'] });
  });

  it('lists backups for restore and never deletes', async () => {
    const name = 'vc-backup-20260101-000000.vcb';
    const { f, calls } = fake((c) =>
      c.url.endsWith('/Backups') && c.method === 'PROPFIND'
        ? multistatus(
            davEntry('/webdav/Backups/', folderType),
            davEntry(`/webdav/Backups/${name}`, `${fileType}<d:getetag>"e"</d:getetag>`),
          )
        : route(c),
    );
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    const t = configuredTarget();
    expect('delete' in t).toBe(false);
    expect(await t.list?.()).toEqual([name]);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('requires evidence of the default drive layout before uploading', async () => {
    const { f, calls } = fake(() => new Response(null, { status: 404 }));
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    await expect(configuredTarget().put('backup.vcb', new Uint8Array())).rejects.toThrow(
      /drive layout/,
    );
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND']);
  });

  it('does not treat the personal-drive root name as a folder', async () => {
    const { f, calls } = fake(route);
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    await expect(configuredTarget('Personal').list?.()).rejects.toThrow(/personal drive/);
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND', 'PROPFIND']);
  });

  it.each([
    () => new Response(null, { status: 307 }),
    () => Object.defineProperty(new Response(null), 'type', { value: 'opaqueredirect' }),
  ])('refuses OxiCloud redirects without forwarding the request', async (redirect) => {
    const { f, calls } = fake((c) => (c.method === 'PROPFIND' ? route(c) : redirect()));
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    await expect(configuredTarget().put('backup.vcb', new Uint8Array())).rejects.toThrow(
      /redirect/i,
    );
    expect(calls.map((c) => c.redirect)).toEqual(['manual', 'manual', 'manual']);
  });

  it('checks the origin grant before any OxiCloud request and again after revocation', async () => {
    const { f, calls } = fake(route);
    contains.mockReset().mockResolvedValue(false);
    vi.stubGlobal('fetch', f);
    const t = configuredTarget();
    await expect(t.list?.()).rejects.toThrow(/permission/i);
    expect(calls).toEqual([]);
    contains.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    await expect(t.get?.('backup.vcb')).rejects.toThrow(/permission/i);
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND', 'PROPFIND']);
  });

  it('fails closed when the browser cannot check the requested origin grant', async () => {
    const { f, calls } = fake(route);
    contains.mockReset().mockRejectedValue(new Error('Invalid match pattern'));
    vi.stubGlobal('fetch', f);
    await expect(configuredTarget().list?.()).rejects.toThrow(/permission/i);
    expect(calls).toEqual([]);
  });
});

describe('OxiCloud port policy', () => {
  async function load(firefox: boolean, server: string) {
    vi.resetModules();
    vi.stubEnv('FIREFOX', firefox ? 'true' : '');
    const { parseConfig, requiredAccess } = await import('../src/background/backup/scheduler');
    const { makeTarget } = await import('../src/backup/make-target');
    const config = parseConfig({
      target: 'oxicloud',
      oxicloud: { server, user: 'fixture-user', password: 'fixture-pw' },
    });
    return { requiredAccess, makeTarget, config };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['http://localhost:8080', 'https://oxi.example:8443'])(
    'refuses %s in Firefox before checking permission or fetching',
    async (server) => {
      const fetcher = vi.fn();
      vi.stubGlobal('fetch', fetcher);
      contains.mockClear();
      const { requiredAccess, makeTarget, config } = await load(true, server);
      const invalidPort = /Firefox.*OxiCloud.*80.*443/;
      expect(() => requiredAccess(config)).toThrow(invalidPort);
      expect(() =>
        makeTarget(config, () => {
          throw new Error('Unexpected Downloads target');
        }),
      ).toThrow(invalidPort);
      expect(contains).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['http://localhost', 'http://localhost/*'],
    ['http://localhost:80', 'http://localhost/*'],
    ['https://oxi.example', 'https://oxi.example/*'],
    ['https://oxi.example:443', 'https://oxi.example/*'],
  ])('uses the Firefox grant for standard-port address %s', async (server, origin) => {
    const { requiredAccess, makeTarget, config } = await load(true, server);
    expect(requiredAccess(config)).toEqual({ origins: [origin] });
    contains.mockReset().mockResolvedValue(false);
    const target = makeTarget(config, () => {
      throw new Error('Unexpected Downloads target');
    });
    await expect(target.list?.()).rejects.toThrow(/permission/i);
    expect(contains).toHaveBeenCalledExactlyOnceWith({ origins: [origin] });
  });

  it.each(['http://localhost:8080', 'https://oxi.example:8443'])(
    'keeps the existing Chrome grant for %s',
    async (server) => {
      const { requiredAccess, config } = await load(false, server);
      expect(requiredAccess(config)).toEqual({ origins: [`${server}/*`] });
    },
  );
});

describe('s3', () => {
  const cfg = {
    endpoint: 'https://s3.example.com',
    region: 'eu-1',
    bucket: 'my-bucket',
    prefix: 'vc',
    accessKey: 'AK',
    secretKey: 'SK',
  };
  const now = () => new Date('2026-01-01T00:00:00Z');

  it('signs a path-style PUT under the prefix', async () => {
    const { calls, f } = fake(() => new Response('', { status: 200 }));
    await s3Target(cfg, f, now).put('vc-backup-1.vcb', new Uint8Array([1, 2]));
    expect(calls[0]?.url).toBe('https://s3.example.com/my-bucket/vc/vc-backup-1.vcb');
    expect(calls[0]?.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AK\/20260101\/eu-1\/s3\/aws4_request/,
    );
  });

  it('lists keys under the prefix and strips it', async () => {
    const xml =
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>vc/vc-backup-1.vcb</Key></Contents><Contents><Key>other/x</Key></Contents><Contents><Key>vc/a&amp;b.vcb</Key></Contents></ListBucketResult>';
    const { calls, f } = fake(() => new Response(xml, { status: 200 }));
    expect(await s3Target(cfg, f, now).list?.()).toEqual(['vc-backup-1.vcb', 'a&b.vcb']);
    expect(calls[0]?.url).toContain('list-type=2&prefix=vc%2F');
  });

  it.each([
    ['no IsTruncated', ''],
    ['a foreign IsTruncated true', '<s3:IsTruncated xmlns:s3="urn:foreign">true</s3:IsTruncated>'],
    [
      'a continuation token',
      '<IsTruncated>false</IsTruncated><NextContinuationToken>n</NextContinuationToken>',
    ],
  ])('lists what one page returned with %s', async (_label, marker) => {
    const xml = `<ListBucketResult>${marker}<Contents><Key>vc/vc-backup-1.vcb</Key></Contents></ListBucketResult>`;
    const t = s3Target(cfg, fake(() => new Response(xml, { status: 200 })).f, now);
    expect(await t.list?.()).toEqual(['vc-backup-1.vcb']);
  });
});

describe('downloading backups', () => {
  const body = () => new Response(new Uint8Array([7, 8, 9]), { status: 200 });
  it('reads a file back from WebDAV and S3', async () => {
    const wd = webdavTarget({ url: 'https://c.example/d', user: 'u', password: 'p' }, fake(body).f);
    expect([...((await wd.get?.('a.vcb')) ?? [])]).toEqual([7, 8, 9]);
    const s3 = s3Target(
      {
        endpoint: 'https://s3.example',
        region: 'r',
        bucket: 'b',
        prefix: '',
        accessKey: 'A',
        secretKey: 'S',
      },
      fake(body).f,
      () => new Date('2026-01-01T00:00:00Z'),
    );
    expect([...((await s3.get?.('a.vcb')) ?? [])]).toEqual([7, 8, 9]);
  });
});
