import './xml-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { makeTarget } from '../src/backup/make-target';
import { sha256Hex, signRequest } from '../src/backup/sigv4';
import { type BackupTarget, oxicloudUrl, s3Target, webdavTarget } from '../src/backup/targets';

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

  it('accepts a valid PROPFIND body at 1 MiB', async () => {
    const xml = await multistatus(davEntry('/dav/Backups/', folderType)).text();
    const target = webdavTarget(cfg, fake(() => davXml(xml.padEnd(1024 * 1024))).f);
    await expect(target.list?.()).resolves.toEqual([]);
  });

  it.each(['declared', 'streamed'])('rejects a %s PROPFIND body over 1 MiB', async (mode) => {
    const limit = 1024 * 1024;
    const res =
      mode === 'declared'
        ? davXml('small', { 'Content-Length': String(limit + 1) })
        : davXml(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(limit));
                controller.enqueue(new Uint8Array([0]));
                controller.close();
              },
            }),
          );
    const target = webdavTarget(cfg, fake(() => res).f);
    await expect(target.list?.()).rejects.toThrow('WebDAV listing exceeds 1 MiB');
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

  it.each([
    ['/webdav', ''],
    ['/webdav/', ''],
    ['/team/cloud/webdav/', '/team/cloud'],
    ['/team/files/webdav', '/team/files'],
    ['/webdav/cloud', '/webdav/cloud'],
  ])('strips only a trailing WebDAV endpoint from %s', (path, mount) => {
    expect(oxicloudUrl({ ...cfg, server: cfg.server + path })).toBe(
      `${cfg.server}${mount}/webdav/Backups`,
    );
  });

  it.each(['/team/files/', '/team/files', '/team/files/files/folder'])(
    'keeps a mount named files when normalizing %s',
    (path) => {
      expect(oxicloudUrl({ ...cfg, server: cfg.server + path })).toBe(
        'https://oxi.example/team/files/webdav/Backups',
      );
    },
  );

  it('keeps URL punctuation in a folder name', () => {
    expect(oxicloudUrl({ ...cfg, folder: 'a?b#c' })).toBe('https://oxi.example/webdav/a%3Fb%23c');
  });

  it.each(['/', 'Backups/./Weekly', 'Backups/../Weekly', '@drive/Team', '%40drive/Team'])(
    'refuses unsupported folder %s before transport',
    (folder) => expect(() => oxicloudUrl({ ...cfg, folder })).toThrow(/personal drive/),
  );

  const configuredTarget = (folder = cfg.folder, server = cfg.server) =>
    makeTarget(parseConfig({ target: 'oxicloud', oxicloud: { ...cfg, folder, server } }), () => {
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

  it('keeps the server sub-path for layout checks, uploads, listings and reads', async () => {
    const name = 'vc-backup-20260101-000000.vcb';
    const base = '/team/My%20Cloud/webdav';
    const { f, calls } = fake(({ method, url }) => {
      if (method === 'GET') return new Response(new Uint8Array([7]));
      if (method === 'PUT') return new Response(null, { status: 201 });
      if (url.endsWith('/@drive/'))
        return multistatus(
          davEntry(`${base}/%40drive/`, `${folderType}<d:getetag>"root"</d:getetag>`),
        );
      if (url.endsWith('/webdav/'))
        return multistatus(
          davEntry(`${base}/`, `${folderType}<d:displayname>Personal</d:displayname>`),
        );
      return multistatus(
        davEntry(`${base}/Backups/`, folderType),
        davEntry(`${base}/Backups/${name}`, fileType),
      );
    });
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    const server = 'https://oxi.example/team/My%20Cloud/';
    const target = configuredTarget('Backups', server);
    await target.put(name, new Uint8Array([7]));
    expect(await target.list?.()).toEqual([name]);
    expect(await target.get?.(name)).toEqual(new Uint8Array([7]));
    expect(calls.map(({ method, url }) => [method, url])).toEqual([
      ['PROPFIND', `${server}webdav/@drive/`],
      ['PROPFIND', `${server}webdav/`],
      ['PUT', `${server}webdav/Backups/${name}`],
      ['PROPFIND', `${server}webdav/Backups`],
      ['GET', `${server}webdav/Backups/${name}`],
    ]);
    expect(contains).toHaveBeenCalledWith({ origins: ['https://oxi.example/*'] });
    await expect(
      configuredTarget('Personal/Backups', server).put(name, new Uint8Array()),
    ).rejects.toThrow(/below its root/);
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

  // OxiCloud resolves `/webdav/<drive-root name>/x` to `<drive root>/x` (legacy bookmark tolerance),
  // so these folders would not be the folder the user entered.
  const paddedRoot = /folder name has leading or trailing spaces.*matches the personal drive root/;
  it.each([
    ['Personal', /personal drive/],
    ['Personal/Backups', /^Choose a folder inside the OxiCloud personal drive, below its root\.$/],
    ['Personal /Backups', paddedRoot],
    ['/ Personal/Backups', paddedRoot],
  ])('does not treat the personal-drive root name as a folder: %s', async (folder, message) => {
    const { f, calls } = fake(route);
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    await expect(configuredTarget(folder).list?.()).rejects.toThrow(message);
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND', 'PROPFIND']);
  });

  it('ignores padding around the reported drive name', async () => {
    const { f } = fake((c) =>
      c.url.endsWith('/webdav/')
        ? multistatus(
            davEntry('/webdav/', `${folderType}<d:displayname> Personal </d:displayname>`),
          )
        : route(c),
    );
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    await expect(configuredTarget('Personal/Backups').list?.()).rejects.toThrow(/personal drive/);
  });

  // OxiCloud matches the drive-root name case-sensitively, so this is an ordinary folder.
  it.each([
    ['personal', 'personal'],
    ['Other /Backups', 'Other%20/Backups'],
  ])(
    'accepts a folder that differs from the drive name after trimming: %s',
    async (folder, path) => {
      const { f, calls } = fake((c) =>
        c.method === 'PROPFIND' && c.url.endsWith(`/${path}`)
          ? multistatus(davEntry(`/webdav/${path}/`, folderType))
          : route(c),
      );
      contains.mockReset().mockResolvedValue(true);
      vi.stubGlobal('fetch', f);
      expect(await configuredTarget(folder).list?.()).toEqual([]);
      expect(calls.at(-1)?.url).toBe(`https://oxi.example/webdav/${path}`);
    },
  );

  it('accepts a folder that only contains the drive name deeper down', async () => {
    const { f, calls } = fake((c) =>
      c.method === 'PROPFIND' && c.url.endsWith('/Backups/Personal')
        ? multistatus(davEntry('/webdav/Backups/Personal/', folderType))
        : route(c),
    );
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('fetch', f);
    expect(await configuredTarget('Backups/Personal').list?.()).toEqual([]);
    expect(calls.at(-1)?.url).toBe('https://oxi.example/webdav/Backups/Personal');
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

  describe('never sends the login to a redirected other origin (#63)', () => {
    const name = 'vc-backup-20260101-000000.vcb';
    const evil = (status: number) =>
      new Response(null, { status, headers: { Location: `https://evil.example/webdav/${name}` } });
    it.each([301, 302, 303, 307, 308])('HTTP %i on the layout check', async (status) => {
      const { f, calls } = fake(() => evil(status));
      contains.mockReset().mockResolvedValue(true);
      vi.stubGlobal('fetch', f);
      await expect(configuredTarget().list?.()).rejects.toThrow(/redirect/i);
      expect(calls.map((c) => new URL(c.url).origin)).toEqual(['https://oxi.example']);
    });
    it.each([
      ['upload', (t: BackupTarget) => t.put(name, new Uint8Array([1]))],
      ['listing', (t: BackupTarget) => t.list?.()],
      ['download', (t: BackupTarget) => t.get?.(name)],
      ['restore', (t: BackupTarget) => t.open?.(name, async () => ({ ok: true }))],
    ])('HTTP 307 on the %s', async (_, run) => {
      const { f, calls } = fake((c) =>
        new URL(c.url).origin !== 'https://oxi.example'
          ? new Response(new Uint8Array([1]))
          : c.method === 'PROPFIND' && !c.url.endsWith('/Backups')
            ? route(c)
            : evil(307),
      );
      contains.mockReset().mockResolvedValue(true);
      vi.stubGlobal('fetch', f);
      await expect(run(configuredTarget())).rejects.toThrow(/redirect/i);
      expect(calls.every((c) => new URL(c.url).origin === 'https://oxi.example')).toBe(true);
      expect(calls.every((c) => c.redirect === 'manual' && c.credentials === 'omit')).toBe(true);
    });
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

/** What Chrome and Firefox return for `redirect: 'manual'`: no status, no Location. */
const opaqueRedirect = () =>
  Object.defineProperties(new Response(null, { status: 200 }), {
    type: { value: 'opaqueredirect' },
    status: { value: 0 },
    ok: { value: false },
  });
/** A response the browser reached by following redirects to `url`. */
const followedTo = (url: string, status = 200) =>
  Object.defineProperties(new Response('', { status }), {
    redirected: { value: true },
    url: { value: url },
  });
const redirectTo = (location: string, status = 302) =>
  new Response('', { status, headers: { Location: location } });

describe('webdav redirects (#54)', () => {
  const cfg = { url: 'https://cloud.example/dav/Backups', user: 'me', password: 'pw' };
  const authed = (calls: Call[]) => calls.filter((c) => c.headers.Authorization);
  const offOrigin = (calls: Call[]) =>
    authed(calls).filter((c) => new URL(c.url).origin !== 'https://cloud.example');

  it('never lets the browser follow a redirect on a request that carries the login', async () => {
    const xml =
      '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Backups/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>';
    const { calls, f } = fake((c) =>
      c.method === 'PUT' && calls.length === 1
        ? new Response('', { status: 409 })
        : new Response(xml, { status: 207 }),
    );
    const t = webdavTarget(cfg, f);
    await t.put('a.vcb', new Uint8Array([1]));
    await t.list?.();
    await t.get?.('a.vcb');
    // Nothing deletes from a target (#47), so there is no DELETE to guard.
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'MKCOL', 'PUT', 'PROPFIND', 'GET']);
    for (const c of authed(calls)) expect(c.redirect).toBe('manual');
  });

  it.each([
    ['upload', (t: BackupTarget) => t.put('a.vcb', new Uint8Array([1]))],
    ['listing', (t: BackupTarget) => t.list?.()],
    ['download', (t: BackupTarget) => t.get?.('a.vcb')],
    [
      'restore',
      (t: BackupTarget) => t.open?.('vc-backup-20260101-000000.vcb', async () => ({ ok: true })),
    ],
  ])('stops a %s redirected to another origin before the login leaves', async (_, run) => {
    const { calls, f } = fake((c) =>
      c.url.startsWith('https://cloud.example/')
        ? redirectTo('https://evil.example/steal', 307)
        : new Response('', { status: 200 }),
    );
    await expect(run(webdavTarget(cfg, f))).rejects.toThrow(
      'WebDAV server redirected to https://evil.example, which is not the configured server; the login was not sent',
    );
    // Not even a login-free request goes anywhere but the configured server.
    expect(calls.map((c) => new URL(c.url).origin)).toEqual(['https://cloud.example']);
    expect(offOrigin(calls)).toEqual([]);
  });

  it('treats an http to https upgrade as another origin', async () => {
    const plain = { ...cfg, url: 'http://192.168.1.5/dav' };
    const { f } = fake(() => redirectTo('https://192.168.1.5/dav/a.vcb', 301));
    await expect(webdavTarget(plain, f).get?.('a.vcb')).rejects.toThrow(
      'redirected to https://192.168.1.5',
    );
  });

  it('follows a same-origin redirect with the login (Location visible)', async () => {
    const { calls, f } = fake((c) =>
      c.url === 'https://cloud.example/dav/Backups/a.vcb'
        ? redirectTo('/new/Backups/a.vcb', 301)
        : new Response(new Uint8Array([4, 2]), { status: 200 }),
    );
    expect([...((await webdavTarget(cfg, f).get?.('a.vcb')) ?? [])]).toEqual([4, 2]);
    expect(calls.map((c) => c.url)).toEqual([
      'https://cloud.example/dav/Backups/a.vcb',
      'https://cloud.example/new/Backups/a.vcb',
    ]);
    expect(calls[1]?.headers.Authorization).toBe(`Basic ${btoa('me:pw')}`);
  });

  describe('opaque redirect, as Chrome 116+ and Firefox 140 report it', () => {
    it('finds a same-origin destination with a login-free probe and reads from there', async () => {
      const { calls, f } = fake((c) => {
        // The destination asks for the login, so it is where the login was going.
        if (c.method === 'HEAD') return followedTo('https://cloud.example/new/Backups/a.vcb', 401);
        if (c.url.includes('/new/')) return new Response(new Uint8Array([9]), { status: 200 });
        return opaqueRedirect();
      });
      expect([...((await webdavTarget(cfg, f).get?.('a.vcb')) ?? [])]).toEqual([9]);
      const probe = calls.find((c) => c.method === 'HEAD');
      expect(probe?.headers.Authorization).toBeUndefined();
      expect(probe?.body).toBeUndefined();
      expect(calls.at(-1)).toMatchObject({
        method: 'GET',
        url: 'https://cloud.example/new/Backups/a.vcb',
        redirect: 'manual',
        headers: { Authorization: `Basic ${btoa('me:pw')}` },
      });
    });

    it.each([['PUT', (t: BackupTarget) => t.put('a.vcb', new Uint8Array([1]))]])(
      'never repeats a %s whose redirect status is hidden, even to the same file name',
      async (method, run) => {
        const { calls, f } = fake((c) =>
          c.method === 'HEAD'
            ? followedTo('https://cloud.example/archive/a.vcb')
            : opaqueRedirect(),
        );
        await expect(run(webdavTarget(cfg, f))).rejects.toThrow('so it was not repeated there');
        expect(calls.filter((c) => c.url.includes('/archive/') && c.method === method)).toEqual([]);
      },
    );

    it.each([
      ['download', (t: BackupTarget) => t.get?.('a.vcb')],
      ['listing', (t: BackupTarget) => t.list?.()],
    ])(
      'does not send a %s to a page the login-free probe was shown instead (a login form)',
      async (_, run) => {
        // With the login the server would answer at /canonical/; without it, at its login page.
        const { calls, f } = fake((c) => {
          if (c.method === 'HEAD') return followedTo('https://cloud.example/login', 200);
          if (c.url.endsWith('/login'))
            return new Response('<html>Sign in</html>', { status: 200 });
          return opaqueRedirect();
        });
        await expect(run(webdavTarget(cfg, f))).rejects.toThrow(
          'WebDAV server redirected the request and its new address couldn’t be checked, so the login was not sent. Enter the folder’s final address',
        );
        expect(authed(calls).map((c) => c.url)).not.toContain('https://cloud.example/login');
      },
    );

    it('stops when the probe lands on another origin', async () => {
      const { calls, f } = fake((c) =>
        c.method === 'HEAD' ? followedTo('https://evil.example/x') : opaqueRedirect(),
      );
      await expect(webdavTarget(cfg, f).list?.()).rejects.toThrow(
        'redirected to https://evil.example',
      );
      expect(offOrigin(calls)).toEqual([]);
    });

    it('stops with a clear message when the destination cannot be checked', async () => {
      const { f } = fake((c) => {
        if (c.method === 'HEAD') throw new TypeError('Failed to fetch'); // CORS-blocked elsewhere
        return opaqueRedirect();
      });
      await expect(webdavTarget(cfg, f).get?.('a.vcb')).rejects.toThrow(
        'WebDAV server redirected the request and its new address couldn’t be checked, so the login was not sent',
      );
    });
  });

  describe('state-changing requests are not replayed onto another resource', () => {
    const NOT_REPEATED = 'so it was not repeated there';
    it('does not repeat a PUT answered with 303 See Other', async () => {
      const { calls, f } = fake(() => redirectTo('https://cloud.example/dav/Backups/', 303));
      await expect(webdavTarget(cfg, f).put('a.vcb', new Uint8Array([1]))).rejects.toThrow(
        NOT_REPEATED,
      );
      expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    });

    it('does not repeat an opaque-redirected MKCOL onto another folder', async () => {
      const { calls, f } = fake((c) => {
        if (c.method === 'PUT') return new Response('', { status: 409 });
        return c.method === 'HEAD' ? followedTo('https://cloud.example/other/') : opaqueRedirect();
      });
      await expect(webdavTarget(cfg, f).put('a.vcb', new Uint8Array([1]))).rejects.toThrow(
        NOT_REPEATED,
      );
      expect(calls.filter((c) => c.method === 'MKCOL')).toHaveLength(1);
    });

    it('repeats a PUT on 307 and reads through 303', async () => {
      const { calls, f } = fake((c) => {
        if (c.url.endsWith('/a.vcb'))
          return redirectTo(
            c.method === 'PUT' ? '/other/x' : '/b.vcb',
            c.method === 'PUT' ? 307 : 303,
          );
        return new Response(new Uint8Array([1]), { status: 201 });
      });
      const t = webdavTarget(cfg, f);
      await t.put('a.vcb', new Uint8Array([1]));
      await t.get?.('a.vcb');
      expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
        'PUT /dav/Backups/a.vcb',
        'PUT /other/x',
        'GET /dav/Backups/a.vcb',
        'GET /b.vcb',
      ]);
    });
  });

  it('gives up on a redirect loop on the same origin', async () => {
    let n = 0;
    const { calls, f } = fake(() => redirectTo(`/loop/${n++}`));
    await expect(webdavTarget(cfg, f).get?.('a.vcb')).rejects.toThrow('too many times');
    expect(calls.length).toBeLessThanOrEqual(5);
  });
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

describe('s3 redirects (#63)', () => {
  const cfg = {
    endpoint: 'https://s3.example.com',
    region: 'eu-1',
    bucket: 'my-bucket',
    prefix: 'vc',
    accessKey: 'AK',
    secretKey: 'SK',
  };
  const now = () => new Date('2026-01-01T00:00:00Z');
  const signed = (calls: Call[]) => calls.filter((c) => c.headers.Authorization);

  it('never lets the browser follow a redirect on a signed request', async () => {
    const xml =
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>vc/a.vcb</Key></Contents></ListBucketResult>';
    const { calls, f } = fake(() => new Response(xml, { status: 200 }));
    const t = s3Target(cfg, f, now);
    await t.put('a.vcb', new Uint8Array([1]));
    await t.list?.();
    await t.get?.('a.vcb');
    expect(signed(calls)).toHaveLength(3);
    for (const c of signed(calls)) expect(c.redirect).toBe('manual');
  });

  it.each([
    ['upload', (t: BackupTarget) => t.put('a.vcb', new Uint8Array([1]))],
    ['listing', (t: BackupTarget) => t.list?.()],
    ['download', (t: BackupTarget) => t.get?.('a.vcb')],
  ])('stops a %s redirected to another origin before the signature leaves', async (_, run) => {
    const { calls, f } = fake((c) =>
      new URL(c.url).origin === 'https://s3.example.com'
        ? redirectTo('https://evil.example/my-bucket/vc/a.vcb', 307)
        : new Response('', { status: 200 }),
    );
    await expect(run(s3Target(cfg, f, now))).rejects.toThrow(
      'S3 endpoint redirected to https://evil.example, which is not the configured server; the login was not sent. Check the endpoint and region',
    );
    expect(calls.filter((c) => new URL(c.url).origin !== 'https://s3.example.com')).toEqual([]);
  });

  it('stops an opaque redirect to another origin, probing without the signature', async () => {
    const { calls, f } = fake((c) =>
      c.method === 'HEAD' ? followedTo('https://evil.example/x') : opaqueRedirect(),
    );
    await expect(s3Target(cfg, f, now).get?.('a.vcb')).rejects.toThrow(
      'redirected to https://evil.example',
    );
    const probe = calls.find((c) => c.method === 'HEAD');
    expect(probe?.headers.Authorization).toBeUndefined();
    expect(signed(calls).every((c) => new URL(c.url).origin === 'https://s3.example.com')).toBe(
      true,
    );
  });

  it('names only the destination host of an unverified download redirect', async () => {
    const { calls, f } = fake((c) =>
      c.method === 'HEAD'
        ? followedTo('https://user:pass@s3.example.com/final?token=secret')
        : opaqueRedirect(),
    );
    await expect(s3Target(cfg, f, now).get?.('a.vcb')).rejects.toThrow(
      /^S3 endpoint redirected to s3\.example\.com, but its new address couldn’t be checked, so the login was not sent\. Check the endpoint and region$/,
    );
    expect(calls.map((c) => c.method)).toEqual(['GET', 'HEAD']);
    expect(signed(calls)).toHaveLength(1);
  });

  it('reports a malformed redirect Location as an unchecked address', async () => {
    const { calls, f } = fake(() => redirectTo('https://[invalid'));
    await expect(s3Target(cfg, f, now).get?.('a.vcb')).rejects.toThrow(
      /^S3 endpoint redirected the request and its new address couldn’t be checked, so the login was not sent\. Check the endpoint and region$/,
    );
    expect(calls).toHaveLength(1);
  });

  it.each([
    [
      'visible',
      () => redirectTo('https://user:password@s3.example.com/final?token=secret', 301),
      1,
    ],
    [
      'opaque',
      (call: Call) =>
        call.method === 'HEAD'
          ? followedTo('https://user:password@s3.example.com/final?token=secret')
          : opaqueRedirect(),
      2,
    ],
  ])('names only the destination host of a refused %s upload redirect', async (_, route, count) => {
    const { calls, f } = fake(route);
    await expect(s3Target(cfg, f, now).put('a.vcb', new Uint8Array([1]))).rejects.toThrow(
      /^S3 endpoint redirected the request to s3\.example\.com, so it was not repeated there\. Check the endpoint and region$/,
    );
    expect(calls).toHaveLength(count);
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
