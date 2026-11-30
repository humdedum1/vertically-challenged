import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { makeTarget } from '../src/backup/make-target';
import { selectToDelete } from '../src/backup/retention';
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
    };
    calls.push(call);
    return responses(call);
  }) as unknown as typeof fetch;
  return { calls, f };
}

const multistatus = (...entries: string[]) =>
  new Response(`<d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`, {
    status: 207,
  });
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

  it('retains and prunes only confirmed direct backup files', async () => {
    const dir = '/dav/Backups/';
    const older = 'vc-backup-20260101-000000-laptop.vcb';
    const newer = 'vc-backup-20260102-000000-laptop.vcb';
    const { f, calls } = fake((c) => {
      if (c.method === 'DELETE') return new Response(null, { status: 204 });
      if (c.headers.Depth === '0') return multistatus(davEntry(dir + older, fileType));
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
    const names = await t.list?.();
    expect(names).toEqual([older, newer, 'notes.txt']);
    for (const name of selectToDelete(names ?? [], 1)) await t.delete?.(name);
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      `https://cloud.example${dir}${older}`,
    ]);
  });

  it.each([
    ['a collection', (href: string) => multistatus(davEntry(`<![CDATA[${href}]]>`, folderType))],
    [
      'conflicting types',
      (href: string) => multistatus(davEntry(href, fileType), davEntry(href, folderType)),
    ],
    ['malformed XML', () => new Response('<d:multistatus', { status: 207 })],
  ] as const)(
    'skips a listed backup when the deletion check returns %s',
    async (_label, response) => {
      const name = 'vc-backup-20260101-000000.vcb';
      const href = `/dav/Backups/${name}`;
      const { f, calls } = fake((c) =>
        c.headers.Depth === '0' ? response(href) : multistatus(davEntry(href, fileType)),
      );
      const t = webdavTarget(cfg, f);
      expect(await t.list?.()).toEqual([name]);
      await t.delete?.(name);
      expect(calls.map((c) => [c.method, c.headers.Depth])).toEqual([
        ['PROPFIND', '1'],
        ['PROPFIND', '0'],
      ]);
    },
  );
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
      '<ListBucketResult><Key>vc/vc-backup-1.vcb</Key><Key>other/x</Key><Key>vc/a&amp;b.vcb</Key></ListBucketResult>';
    const { calls, f } = fake(() => new Response(xml, { status: 200 }));
    expect(await s3Target(cfg, f, now).list?.()).toEqual(['vc-backup-1.vcb', 'a&b.vcb']);
    expect(calls[0]?.url).toContain('list-type=2&prefix=vc%2F');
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
