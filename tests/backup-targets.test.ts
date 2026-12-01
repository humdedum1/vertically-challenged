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
    ['an unverified file', () => multistatus(folder, davEntry(sample, fileType, 404))],
    [
      'an ambiguous file',
      () => multistatus(folder, davEntry(sample, fileType), davEntry(sample, folderType)),
    ],
    ['a response with no href', () => multistatus(folder, davEntry('', fileType))],
    [
      'an unverified backup alongside an unrelated file',
      () => multistatus(folder, davEntry('/dav/Backups/notes.txt', fileType), davEntry(sample, '')),
    ],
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
  ])(
    'offers a direct backup whose type is %s for restore, never for retention',
    async (_l, row) => {
      const { f, calls } = fake((c) =>
        c.method === 'GET'
          ? new Response('bytes')
          : multistatus(folder, row, davEntry(at(typed), fileType)),
      );
      const t = webdavTarget(cfg, f);
      expect((await t.listRestorable?.())?.sort()).toEqual([typed, untyped]);
      // An incomplete listing is never evidence for cleanup.
      await expect(t.list?.()).rejects.toThrow('WebDAV listing could not be read');
      expect(new TextDecoder().decode(await t.get?.(untyped))).toBe('bytes');
      const only = webdavTarget(cfg, fake(() => multistatus(folder, row)).f);
      expect(await only.listRestorable?.()).toEqual([untyped]);
      await expect(only.list?.()).rejects.toThrow('WebDAV listing could not be read');
      await expect(only.delete?.(untyped, undefined, '"e1"')).rejects.toThrow(
        'WebDAV listing could not be read',
      );
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    },
  );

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
    expect(await one.listRestorable?.()).toEqual([typed]);
  });

  it('refuses an incomplete listing for cleanup and prunes only a confirmed file', async () => {
    const dir = '/dav/Backups/';
    const older = 'vc-backup-20260101-000000-laptop.vcb';
    const newer = 'vc-backup-20260102-000000-laptop.vcb';
    const { f, calls } = fake((c) => {
      if (c.method === 'DELETE') return new Response(null, { status: 204 });
      if (c.headers.Depth === '0')
        return multistatus(davEntry(dir + older, `${fileType}<d:getetag>"e1"</d:getetag>`));
      return multistatus(
        davEntry(dir, folderType),
        davEntry(dir + older, fileType),
        davEntry(`https://cloud.example${dir}${newer}`, '<d:resourcetype></d:resourcetype>'),
        davEntry(`${dir}vc-backup-20260103-000000-laptop.vcb`, folderType),
        davEntry(`${dir}vc-backup-20260104-000000-laptop.vcb`, fileType, 404),
        davEntry(`${dir}vc-backup-20260105-000000-laptop.vcb`, ''),
        davEntry(`${dir}vc-backup-20260106-000000-laptop.vcb/`, fileType),
        davEntry(`${dir}subfolder/vc-backup-20260107-000000-laptop.vcb`, fileType),
        davEntry('/dav/Other/vc-backup-20260108-000000-laptop.vcb', fileType),
        davEntry(`${dir}notes.txt`, fileType),
      );
    });
    const t = webdavTarget(cfg, f);
    await expect(t.list?.()).rejects.toThrow('WebDAV listing could not be read');
    expect(await t.listRestorable?.()).toEqual(expect.arrayContaining([older, newer]));
    await t.delete?.(older, undefined, '"e1"');
    const deletes = calls.filter((c) => c.method === 'DELETE');
    expect(deletes.map((c) => [c.url, c.headers['If-Match']])).toEqual([
      [`https://cloud.example${dir}${older}`, '"e1"'],
    ]);
    expect(calls.find((c) => c.headers.Depth === '0')?.body).toContain('<getetag/>');
  });

  const name = 'vc-backup-20260101-000000.vcb';
  const href = `/dav/Backups/${name}`;
  const recheck = (response: (c: Call) => Response) => {
    const { f, calls } = fake((c) =>
      c.headers.Depth === '0' || c.method === 'DELETE'
        ? response(c)
        : multistatus(davEntry('/dav/Backups/', folderType), davEntry(href, fileType)),
    );
    return { t: webdavTarget(cfg, f), calls };
  };
  const methods = (calls: Call[]) => calls.map((c) => [c.method, c.headers.Depth]);

  it.each([
    [
      'a collection',
      () => multistatus(davEntry(`<![CDATA[${href}]]>`, folderType)),
      'a copy turned into a folder, so it was kept',
    ],
    ['a missing resource', () => new Response(null, { status: 404 }), undefined],
  ] as const)(
    'sends no DELETE when the deletion check finds %s',
    async (_label, response, error) => {
      const { t, calls } = recheck(response);
      expect(await t.list?.()).toEqual([name]);
      const result = t.delete?.(name, undefined, '"e1"');
      await (error ? expect(result).rejects.toThrow(error) : result);
      expect(methods(calls)).toEqual([
        ['PROPFIND', '1'],
        ['PROPFIND', '0'],
      ]);
    },
  );

  it.each([
    ['conflicting types', () => multistatus(davEntry(href, fileType), davEntry(href, folderType))],
    ['malformed XML', () => new Response('<d:multistatus', { status: 207 })],
    ['an empty multistatus', () => multistatus()],
    ['a non-multistatus success', () => new Response('<html/>')],
    ['another resource', () => multistatus(davEntry('/dav/Backups/other.vcb', fileType))],
  ] as const)(
    'reports retention as unreadable when the deletion check returns %s',
    async (_label, response) => {
      const { t, calls } = recheck(response);
      await t.list?.();
      await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
        'WebDAV listing could not be read',
      );
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    },
  );

  it.each([
    ['no ETag', ''],
    ['a weak ETag', '<d:getetag>W/"e1"</d:getetag>'],
    ['a malformed ETag', '<d:getetag>e1</d:getetag>'],
  ])('skips deletion and reports why when the server gives %s', async (_label, etag) => {
    const { t, calls } = recheck(() => multistatus(davEntry(href, fileType + etag)));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      /WebDAV delete skipped.*ETag/,
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('binds the DELETE to the verified file and reports a failed precondition', async () => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE'
        ? new Response(null, { status: 412 })
        : multistatus(davEntry(href, `${fileType}<d:getetag>"abc-1"</d:getetag>`)),
    );
    await expect(t.delete?.(name, undefined, '"abc-1"')).rejects.toThrow(
      'WebDAV delete failed (HTTP 412)',
    );
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', headers: { 'If-Match': '"abc-1"' } });
    // A refused precondition is never retried without it.
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  const etag = '<d:getetag>"e1"</d:getetag>';
  const ok = (props: string, status = 200) =>
    `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 ${status} X</d:status></d:propstat>`;
  const row = (at: string, ...stats: string[]) =>
    `<d:response><d:href>${at}</d:href>${stats.join('')}</d:response>`;
  const xml =
    (...rows: string[]) =>
    () =>
      multistatus(...rows);

  it.each([
    ['one propstat', xml(row(href, ok(fileType + etag)))],
    [
      'split successful propstats',
      xml(row(href, ok(fileType), ok(etag), ok('<d:getlastmodified/>', 404))),
    ],
    ['an absolute same-origin href', xml(row(`https://cloud.example${href}`, ok(fileType + etag)))],
    ['a differently encoded href', xml(row(href.replace('.vcb', '%2Evcb'), ok(fileType + etag)))],
  ] as const)('deletes the exact verified file given %s', async (_label, response) => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE' ? new Response(null, { status: 204 }) : response(),
    );
    await t.delete?.(name, undefined, '"e1"');
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.headers['If-Match'])).toEqual([
      '"e1"',
    ]);
  });

  it.each([
    [
      'the parent folder alongside the file',
      xml(row('/dav/Backups/', ok(folderType)), row(href, ok(fileType + etag))),
    ],
    ['the file listed twice', xml(row(href, ok(fileType + etag)), row(href, ok(fileType + etag)))],
    ['a file at another path', xml(row(`/dav/Other/${name}`, ok(fileType + etag)))],
    ['a file below the requested path', xml(row(`${href}/${name}`, ok(fileType + etag)))],
    ['a foreign origin', xml(row(`https://other.example${href}`, ok(fileType + etag)))],
    ['a file href with a trailing slash', xml(row(`${href}/`, ok(fileType + etag)))],
    [
      'two hrefs',
      xml(
        `<d:response><d:href>${href}</d:href><d:href>${href}</d:href>${ok(fileType + etag)}</d:response>`,
      ),
    ],
    [
      'a propstat with two statuses',
      xml(
        row(
          href,
          ok(fileType + etag).replace(
            '</d:propstat>',
            '<d:status>HTTP/1.1 200 X</d:status></d:propstat>',
          ),
        ),
      ),
    ],
    [
      'a propstat with two props',
      xml(
        row(
          href,
          ok(fileType + etag).replace('</d:prop>', `</d:prop><d:prop>${fileType}</d:prop>`),
        ),
      ),
    ],
    [
      'a malformed propstat beside a valid one',
      xml(
        row(href, ok(fileType + etag), `<d:propstat><d:prop>${folderType}</d:prop></d:propstat>`),
      ),
    ],
    [
      'an ETag both found and missing',
      xml(row(href, ok(fileType + etag), ok('<d:getetag/>', 404))),
    ],
    ['a type both found and missing', xml(row(href, ok(fileType + etag), ok(folderType, 404)))],
    [
      'two successful ETags',
      xml(row(href, ok(fileType + etag), ok('<d:getetag>"e2"</d:getetag>'))),
    ],
    [
      'a response-level status',
      xml(`<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 200 OK</d:status></d:response>`),
    ],
  ] as const)('refuses an ambiguous deletion check with %s', async (_label, response) => {
    const { t, calls } = recheck(response);
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(/could not be read|ETag/);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  // Depth-zero mutation proof: exact URI identity (RFC 3986 §6.2.2), not decoded path segments.
  const fileProps = ok(fileType + etag);
  const prune = (folderUrl: string, at: string, status = 204) => {
    const { f, calls } = fake((c) =>
      c.method === 'DELETE'
        ? new Response(null, { status })
        : multistatus(
            // Cleanup lists only a Depth 1 answer that includes the folder's own row.
            ...(c.headers.Depth === '1' ? [davEntry(new URL(folderUrl).pathname, folderType)] : []),
            `<d:response><d:href>${at}</d:href>${fileProps}</d:response>`,
          ),
    );
    return { t: webdavTarget({ ...cfg, url: folderUrl }, f), calls };
  };
  const deleted = (calls: Call[]) => calls.filter((c) => c.method === 'DELETE').map((c) => c.url);

  it.each([
    [
      'unreserved escapes and escape case',
      'https://cloud.example/dav/a%3bb/',
      `/dav/a%3Bb/vc%2dbackup-20260101-000000%2Evcb`,
    ],
    [
      'an uppercase scheme and host with the default port',
      'https://cloud.example/dav/Backups/',
      `HTTPS://CLOUD.EXAMPLE:443${href}`,
    ],
    [
      'a UTF-8 escaped device name',
      'https://cloud.example/dav/Backups/',
      '/dav/Backups/vc-backup-20260101-000000-caf%c3%a9.vcb',
    ],
  ])('deletes when the href names the same URI: %s', async (_label, folderUrl, at) => {
    const n = at.includes('caf') ? 'vc-backup-20260101-000000-café.vcb' : name;
    const { t, calls } = prune(folderUrl, at);
    await t.delete?.(n, undefined, '"e1"');
    expect(deleted(calls)).toHaveLength(1);
  });

  it.each([
    [
      'an escaped reserved character for a literal one',
      'https://cloud.example/dav/a;b/',
      `/dav/a%3Bb/${name}`,
    ],
    [
      'a literal reserved character for an escaped one',
      'https://cloud.example/dav/a%3Bb/',
      `/dav/a;b/${name}`,
    ],
    ['a path-relative href', cfg.url, name],
    ['a dot-relative href', cfg.url, `./${name}`],
    ['a network-path href', cfg.url, `//cloud.example${href}`],
    ['a dot segment', cfg.url, `/dav/Other/../Backups/${name}`],
    ['an encoded dot segment', cfg.url, `/dav/Other/%2e%2E/Backups/${name}`],
    ['a single dot segment', cfg.url, `/dav/Backups/./${name}`],
    ['an empty query', cfg.url, `${href}?`],
    ['a query', cfg.url, `${href}?v=1`],
    ['an empty fragment', cfg.url, `${href}#`],
    ['a malformed escape', cfg.url, `${href}%zz`],
    ['a truncated escape', cfg.url, `${href}%4`],
    ['a space', cfg.url, '/dav/Backups/vc-backup-20260101-000000 .vcb'],
    ['a backslash', cfg.url, `/dav\\Backups/${name}`],
    ['user info', cfg.url, `https://me@cloud.example${href}`],
    ['another scheme', cfg.url, `http://cloud.example${href}`],
    ['another port', cfg.url, `https://cloud.example:8443${href}`],
    ['a doubled slash', cfg.url, `/dav//Backups/${name}`],
    ['a trailing slash on a file', cfg.url, `${href}/`],
  ])('refuses a deletion check whose href is %s', async (_label, folderUrl, at) => {
    const { t, calls } = prune(folderUrl, at);
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(deleted(calls)).toEqual([]);
  });

  it('refuses a verified collection named by the exact path with a trailing slash', async () => {
    const { t, calls } = recheck(xml(row(`${href}/`, ok(folderType + etag))));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow('turned into a folder');
    expect(deleted(calls)).toEqual([]);
  });

  it('sends the check and the single conditional DELETE to the exact URL without following redirects', async () => {
    const { t, calls } = prune(cfg.url, href);
    await t.list?.();
    await t.delete?.(name, undefined, '"e1"');
    const exact = `https://cloud.example${href}`;
    expect(calls.map((c) => [c.method, c.url, c.headers.Depth, c.redirect, c.credentials])).toEqual(
      [
        ['PROPFIND', 'https://cloud.example/dav/Backups', '1', undefined, 'omit'],
        ['PROPFIND', exact, '0', 'manual', 'omit'],
        ['DELETE', exact, undefined, 'manual', 'omit'],
      ],
    );
    expect(calls.at(-1)?.headers).toMatchObject({
      'If-Match': '"e1"',
      Authorization: `Basic ${btoa('me:pw')}`,
    });
  });

  it.each([301, 302, 307, 308])(
    'refuses a %i redirect on the check or the DELETE, once',
    async (status) => {
      const moved = { status, headers: { Location: 'https://cloud.example/dav/Other/x.vcb' } };
      const check = fake(() => new Response(null, moved));
      await expect(webdavTarget(cfg, check.f).delete?.(name, undefined, '"e1"')).rejects.toThrow(
        /redirect/,
      );
      expect(check.calls.map((c) => c.method)).toEqual(['PROPFIND']);
      const { t, calls } = prune(cfg.url, href, status);
      await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(/redirect/);
      expect(deleted(calls)).toHaveLength(1);
    },
  );

  it.each([
    ['a non-HTTP status', ok('<d:getlastmodified/>').replace('HTTP/1.1 200 X', 'OK')],
    [
      'a status with a nested element',
      ok('<d:getlastmodified/>').replace('HTTP/1.1 200 X', 'HTTP/1.1 <d:b/>200 X'),
    ],
    ['an empty status', ok('<d:getlastmodified/>').replace('HTTP/1.1 200 X', '')],
    ['a status without a code', ok('<d:getlastmodified/>').replace('HTTP/1.1 200 X', 'HTTP/1.1 X')],
  ])('refuses a deletion check with %s in another propstat', async (_label, extra) => {
    const { t, calls } = recheck(xml(row(href, fileProps, extra)));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(deleted(calls)).toEqual([]);
  });

  it('accepts well-formed non-2xx groups for unrelated properties', async () => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : multistatus(
            row(
              href,
              ok(fileType),
              ok('<d:getcontentlanguage/>', 404),
              ok(etag),
              ok('<d:quota-used-bytes/>', 403),
            ),
          ),
    );
    await t.delete?.(name, undefined, '"e1"');
    expect(deleted(calls)).toHaveLength(1);
  });

  // Depth-zero href identity: only XML whitespace around the text is formatting.
  const nbsp = ' ';
  it.each([
    ['a raw trailing no-break space', `${href}${nbsp}`],
    ['a numeric reference to a trailing no-break space', `${href}&#160;`],
    ['a percent-encoded trailing no-break space', `${href}%C2%A0`],
    ['a leading no-break space', `${nbsp}${href}`],
  ])('refuses a deletion check whose href has %s', async (_label, at) => {
    const { t, calls } = recheck(xml(row(at, ok(fileType + etag))));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it.each([
    ['raw', '/dav/Backups/vc-backup-20260101-000000-café.vcb'],
    ['numeric-reference', '/dav/Backups/vc-backup-20260101-000000-caf&#xe9;.vcb'],
    ['XML-indented', '\n\t /dav/Backups/vc-backup-20260101-000000-café.vcb\r\n '],
  ])('deletes when a %s Unicode href names the requested backup', async (_label, at) => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : multistatus(row(at, ok(fileType + etag))),
    );
    await t.delete?.('vc-backup-20260101-000000-café.vcb', undefined, '"e1"');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  // Status lines must be valid HTTP (RFC 9112 §4) and the document legal XML 1.0 (§2.2).
  const extra = (status: string) =>
    `<d:propstat><d:prop><d:getlastmodified/></d:prop><d:status>${status}</d:status></d:propstat>`;
  it.each([
    ['DEL in the reason phrase', extra('HTTP/1.1 404 Not\u007fFound')],
    ['a reference to U+0001 in the reason phrase', extra('HTTP/1.1 404 Not&#1;Found')],
    ['a raw U+0001 in the reason phrase', extra('HTTP/1.1 404 Not\u0001Found')],
    ['a vertical tab trimmed from the status', extra('&#11;HTTP/1.1 404 Not Found')],
    [
      'a reference to U+FFFE elsewhere',
      '<d:propstat><d:prop><d:displayname>&#xFFFE;</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>',
    ],
    [
      'a reference to a lone surrogate elsewhere',
      `<d:propstat><d:prop><d:displayname>&#xD800;</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`,
    ],
  ])('refuses a deletion check with %s', async (_label, group) => {
    const { t, calls } = recheck(xml(row(href, ok(fileType), ok(etag), group)));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it.each([
    ['HTAB in the reason phrase', 'HTTP/1.1 404 Not\tFound'],
    ['an empty reason phrase', 'HTTP/1.1 404 '],
    ['an omitted reason phrase', 'HTTP/1.1 404'],
    ['obs-text in the reason phrase', 'HTTP/1.1 404 Introuvé'],
    ['XML indentation around the status', '\n      HTTP/1.1 404 Not Found\n    '],
  ])('accepts a valid status line with %s', async (_label, status) => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : multistatus(row(href, ok(fileType), ok(etag), extra(status))),
    );
    await t.delete?.(name, undefined, '"e1"');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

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
  // Namespaces in XML §3: reserved prefixes and namespace names, on the href element.
  const ns = (attrs: string) => body().replace('<d:href>', `<d:href ${attrs}>`);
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
  const adjacent: [string, string][] = [
    ['an NBSP around an attribute equals sign', body().replace('xmlns:d=', 'xmlns:d = ')],
    ['a reference to a tab after the root', body('', '', '&#x9;')],
    ['an entity reference before the root', body('', '&amp;')],
    ['whitespace before the XML declaration', body(' <?xml version="1.0"?>')],
    ['a declaration without a version', body('<?xml encoding="UTF-8"?>')],
    ['a declaration with an unknown pseudo-attribute', body('<?xml version="1.0" foo="x"?>')],
    [
      'declaration pseudo-attributes out of order',
      body('<?xml version="1.0" standalone="yes" encoding="UTF-8"?>'),
    ],
    [
      'declaration pseudo-attributes without a separator',
      body('<?xml version="1.0"encoding="UTF-8"?>'),
    ],
    ['a comment containing a double hyphen', body('', '<!-- a -- b -->')],
    ['a colon in a processing-instruction target', body('', '<?p:i x?>')],
    ['a comment ending in a hyphen', body('', '', '<!-- a --->')],
    ['an undeclared attribute prefix', body().replace('<d:href>', '<d:href x:y="1">')],
    ['an empty prefixed namespace declaration', body().replace('<d:href>', '<d:href xmlns:p="">')],
    ['a declaration of the xmlns prefix', body().replace('<d:href>', '<d:href xmlns:xmlns="u">')],
    ['the XML namespace as the default', ns('xmlns="http://www.w3.org/XML/1998/namespace"')],
    ['the xmlns namespace as the default', ns('xmlns="http://www.w3.org/2000/xmlns/"')],
    [
      'a referenced xmlns namespace as the default',
      ns('xmlns="&#x68;ttp://www.w3.org/2000/xmlns/"'),
    ],
    ['a prefix bound to the xmlns namespace', ns('xmlns:p="http://www.w3.org/2000/xmlns/"')],
    ['a prefix bound to the XML namespace', ns('xmlns:p="http://www.w3.org/XML/1998/namespace"')],
    ['the xml prefix bound elsewhere', ns('xmlns:xml="u"')],
    [
      'the xml prefix bound to the xmlns namespace',
      ns('xmlns:xml="http://www.w3.org/2000/xmlns/"'),
    ],
    [
      'a duplicate expanded attribute name',
      body().replace('<d:href>', '<d:href xmlns:a="u" xmlns:b="u" a:x="1" b:x="2">'),
    ],
    ['an NBSP before the ETag', body().replace('<d:getetag>"e1"', '<d:getetag> "e1"')],
    [
      'an NBSP inside the resource type',
      body().replace(fileType, '<d:resourcetype> </d:resourcetype>'),
    ],
  ];
  it.each([...lexical, ...adjacent])('refuses a deletion check with %s', async (_label, text) => {
    const { t, calls } = recheck(() => davXml(text));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND']);
  });

  it.each([
    [
      'XML whitespace in tags and around equals signs',
      body()
        .replace('<d:status>', '<d:status\t\r\n >')
        .replace('</d:href>', '</d:href \n>')
        .replace('xmlns:d=', 'xmlns:d \t=\r\n'),
    ],
    ['XML whitespace around the root', body('', ' \t\r\n', '\n\r\t ')],
    [
      'a full declaration',
      body("<?xml version='1.0'\n encoding=\"UTF-8\"\tstandalone='no' ?>", '\n'),
    ],
    [
      'processing instructions and comments outside the root',
      body('<?xml version="1.0"?>', '<!-- a - b --><?pi x?>', '<?pi?><!---->'),
    ],
    [
      'the predeclared xml prefix',
      body().replace('<d:href>', '<d:href xml:lang="en" xmlns:p="u" p:x="1">'),
    ],
    [
      'the DAV namespace as the default',
      body()
        .replace(/<(\/?)d:/g, '<$1')
        .replace('xmlns:d=', 'xmlns='),
    ],
    ['an undeclared default namespace', ns('xmlns=""')],
    [
      'a correctly declared xml prefix',
      ns('xmlns:xml="http://www.w3.org/XML/1998/namespace" xml:lang="en"'),
    ],
    [
      'Unicode text inside an element',
      body().replace('<d:getlastmodified/>', '<d:displayname> a &#160;</d:displayname>'),
    ],
  ])('deletes once given %s', async (_label, text) => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE' ? new Response(null, { status: 204 }) : davXml(text),
    );
    await t.delete?.(name, undefined, '"e1"');
    expect(calls.map((c) => [c.method, c.headers['If-Match']])).toEqual([
      ['PROPFIND', undefined],
      ['DELETE', '"e1"'],
    ]);
  });

  // XML parses no references in comments, processing instructions or CDATA (§2.4).
  const literal = (inner: string) =>
    body().replace('<d:getlastmodified/>', `<d:displayname>${inner}</d:displayname>`);
  it.each([
    ['a comment', literal('<!-- &#1; &#xD800; -->')],
    ['a processing instruction', literal('<?note &#1; &#x110000;?>')],
    ['CDATA', literal('<![CDATA[&#1; &#xFFFE;]]>')],
    ['a comment outside the root', body('', '<!--&#1;-->')],
  ])('deletes once given literal reference text in %s', async (_label, text) => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE' ? new Response(null, { status: 204 }) : davXml(text),
    );
    await t.delete?.(name, undefined, '"e1"');
    expect(calls.map((c) => [c.method, c.headers['If-Match']])).toEqual([
      ['PROPFIND', undefined],
      ['DELETE', '"e1"'],
    ]);
  });

  it.each([
    ['a parsed reference beside a comment', literal('<!--&#1;-->&#1;')],
    ['a parsed reference after CDATA', literal('<![CDATA[&#1;]]>&#xFFFE;')],
    ['a reference in an attribute', ns('x="&#1;"')],
    ['a reference in a single-quoted attribute', ns("x='&#xD800;'")],
    ['a reference in a namespace name', ns('xmlns:p="u&#1;"')],
    ['a raw control in a comment', literal('<!--\u0001-->')],
    ['a raw control in a processing instruction', literal('<?note \u0001?>')],
    ['a raw control in CDATA', literal('<![CDATA[\u0001]]>')],
    ['a raw noncharacter in a comment', literal('<!--￾-->')],
    ['a double hyphen beside literal text', literal('<!--&#1;--x-->')],
    ['a literal reference in the href', body().replace(href, `<![CDATA[${href}&#1;]]>`)],
    [
      'a literal reference as the type',
      body().replace(fileType, '<d:resourcetype><![CDATA[&#1;]]></d:resourcetype>'),
    ],
  ])('refuses a deletion check with %s', async (_label, text) => {
    const { t, calls } = recheck(() => davXml(text));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND']);
  });

  it.each(lexical)('keeps depth-one restore listings for %s', async (_label, text) => {
    const t = webdavTarget(cfg, fake(() => new Response(text, { status: 207 })).f);
    await expect(t.listRestorable?.()).resolves.toEqual([name]);
  });

  // Encoding proof (XML 1.0 §4.3.3, RFC 7303 §3.2): bytes, media-type charset and declaration
  // must agree on UTF-8 or BOM-marked UTF-16 before the depth-zero answer can authorize a DELETE.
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
  const encodings: [string, Uint8Array<ArrayBuffer>, HeadersInit][] = [
    ['UTF-8 with a charset', utf8(body()), type('; charset=utf-8')],
    ['UTF-8 with a quoted charset', utf8(body()), type(';charset="UTF-8"', 'text/xml')],
    ['UTF-8 with a BOM and declaration', utf8(decl('utf-8'), true), type('; charset=UTF-8')],
    ['UTF-8 with only a declaration', utf8(decl('UTF-8')), type('')],
    ['UTF-8 without any label', utf8(body()), type('')],
    ['UTF-8 with an XML-based media type', utf8(body()), type('', 'application/vnd.x+xml')],
    ['little-endian UTF-16', utf16(decl('UTF-16'), true), type('; charset=utf-16')],
    ['big-endian UTF-16 with no charset', utf16(decl('utf-16'), false), type('')],
    ['UTF-16 with no declaration', utf16(body(), true), type('; charset="UTF-16"')],
  ];
  it.each(encodings)('deletes once given %s', async (_label, bytes, headers) => {
    const { t, calls } = recheck((c) =>
      c.method === 'DELETE' ? new Response(null, { status: 204 }) : davXml(bytes, headers),
    );
    await t.delete?.(name, undefined, '"e1"');
    expect(calls.map((c) => [c.method, c.headers['If-Match']])).toEqual([
      ['PROPFIND', undefined],
      ['DELETE', '"e1"'],
    ]);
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
  it.each(unproven)('refuses a deletion check with %s', async (_label, bytes, headers) => {
    const { t, calls } = recheck(() => davXml(bytes, headers));
    await expect(t.delete?.(name, undefined, '"e1"')).rejects.toThrow(
      'WebDAV listing could not be read',
    );
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND']);
  });

  // Depth-one reads decode by BOM as before and ignore the labels.
  it.each(unproven.slice(0, -2))(
    'keeps depth-one restore listings with %s',
    async (_label, bytes, headers) => {
      const t = webdavTarget(cfg, fake(() => davXml(bytes, headers)).f);
      await expect(t.listRestorable?.()).resolves.toEqual([name]);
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

  it('lists backups for restore but never deletes: OxiCloud DELETE ignores If-Match', async () => {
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
    expect(t.delete).toBeUndefined();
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

  // Cleanup needs positive proof of a complete page; restore still lists what it got.
  it.each([
    ['no IsTruncated', ''],
    ['a prefixed IsTruncated true', '<s3:IsTruncated>true</s3:IsTruncated>'],
    [
      'a continuation token',
      '<IsTruncated>false</IsTruncated><NextContinuationToken>n</NextContinuationToken>',
    ],
    ['two IsTruncated', '<IsTruncated>false</IsTruncated><IsTruncated>true</IsTruncated>'],
  ])('refuses a cleanup listing with %s', async (_label, marker) => {
    const xml = `<ListBucketResult>${marker}<Contents><Key>vc/vc-backup-1.vcb</Key></Contents></ListBucketResult>`;
    const t = s3Target(cfg, fake(() => new Response(xml, { status: 200 })).f, now);
    await expect(t.list?.()).rejects.toThrow('the S3 listing was incomplete');
    expect(await t.listRestorable?.()).toEqual(['vc-backup-1.vcb']);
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
