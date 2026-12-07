import { describe, expect, it } from 'vitest';
import { sha256Hex, signRequest } from '../src/backup/sigv4';
import { type BackupTarget, s3Target, webdavTarget } from '../src/backup/targets';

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

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect?: RequestRedirect;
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
      body: init.body,
    };
    calls.push(call);
    return responses(call);
  }) as unknown as typeof fetch;
  return { calls, f };
}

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
    const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/Backups/</d:href></d:response>
      <d:response><d:href>/dav/Backups/vc-backup-1%20x.vcb</d:href></d:response></d:multistatus>`;
    const t = webdavTarget(cfg, fake(() => new Response(xml, { status: 207 })).f);
    expect(await t.list?.()).toContain('vc-backup-1 x.vcb');
    const bad = webdavTarget(cfg, fake(() => new Response('', { status: 401 })).f);
    await expect(bad.put('a', new Uint8Array())).rejects.toThrow('WebDAV upload failed (HTTP 401)');
  });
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
    const xml = '<d:multistatus xmlns:d="DAV:"></d:multistatus>';
    const { calls, f } = fake((c) =>
      c.method === 'PUT' && calls.length === 1
        ? new Response('', { status: 409 })
        : new Response(xml, { status: 207 }),
    );
    const t = webdavTarget(cfg, f);
    await t.put('a.vcb', new Uint8Array([1]));
    await t.list?.();
    await t.get?.('a.vcb');
    await t.delete?.('a.vcb');
    expect(calls.map((c) => c.method)).toEqual([
      'PUT',
      'MKCOL',
      'PUT',
      'PROPFIND',
      'GET',
      'DELETE',
    ]);
    for (const c of authed(calls)) expect(c.redirect).toBe('manual');
  });

  it.each([
    ['upload', (t: BackupTarget) => t.put('a.vcb', new Uint8Array([1]))],
    ['listing', (t: BackupTarget) => t.list?.()],
    ['download', (t: BackupTarget) => t.get?.('a.vcb')],
    ['delete', (t: BackupTarget) => t.delete?.('a.vcb')],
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

    it.each([
      ['PUT', (t: BackupTarget) => t.put('a.vcb', new Uint8Array([1]))],
      ['DELETE', (t: BackupTarget) => t.delete?.('a.vcb')],
    ])(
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
    it('does not repeat a DELETE answered with 303 See Other', async () => {
      const { calls, f } = fake(() => redirectTo('https://cloud.example/dav/Backups/', 303));
      await expect(webdavTarget(cfg, f).delete?.('a.vcb')).rejects.toThrow(NOT_REPEATED);
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
    });

    it('does not repeat an opaque-redirected DELETE onto the folder', async () => {
      const { calls, f } = fake((c) =>
        c.method === 'HEAD' ? followedTo('https://cloud.example/dav/Backups/') : opaqueRedirect(),
      );
      await expect(webdavTarget(cfg, f).delete?.('a.vcb')).rejects.toThrow(NOT_REPEATED);
      expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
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
      '<ListBucketResult><Key>vc/vc-backup-1.vcb</Key><Key>other/x</Key><Key>vc/a&amp;b.vcb</Key></ListBucketResult>';
    const { calls, f } = fake(() => new Response(xml, { status: 200 }));
    expect(await s3Target(cfg, f, now).list?.()).toEqual(['vc-backup-1.vcb', 'a&b.vcb']);
    expect(calls[0]?.url).toContain('list-type=2&prefix=vc%2F');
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
    const { calls, f } = fake(() => new Response('<Key>vc/a.vcb</Key>', { status: 200 }));
    const t = s3Target(cfg, f, now);
    await t.put('a.vcb', new Uint8Array([1]));
    await t.list?.();
    await t.get?.('a.vcb');
    await t.delete?.('a.vcb');
    expect(signed(calls)).toHaveLength(4);
    for (const c of signed(calls)) expect(c.redirect).toBe('manual');
  });

  it.each([
    ['upload', (t: BackupTarget) => t.put('a.vcb', new Uint8Array([1]))],
    ['listing', (t: BackupTarget) => t.list?.()],
    ['download', (t: BackupTarget) => t.get?.('a.vcb')],
    ['delete', (t: BackupTarget) => t.delete?.('a.vcb')],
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
