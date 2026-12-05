import { readBody } from './codec';
import { sha256Hex, signRequest } from './sigv4';

export interface BackupTarget {
  put(name: string, bytes: Uint8Array): Promise<void>;
  list?(): Promise<string[]>;
  delete?(name: string): Promise<void>;
  /** Reads one backup back, for restoring from the server. */
  get?(name: string): Promise<Uint8Array>;
}

export interface WebDavConfig {
  /** Folder URL, e.g. https://cloud.example.com/remote.php/dav/files/me/Backups */
  url: string;
  user: string;
  password: string;
}
export interface S3Config {
  /** e.g. https://s3.eu-west-1.amazonaws.com or https://<id>.r2.cloudflarestorage.com */
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKey: string;
  secretKey: string;
}
type Fetch = typeof fetch;

/** Secrets must never reach logs or the UI, so errors carry only the verb and status. */
async function ok(res: Response, what: string): Promise<Response> {
  if (!res.ok) throw new Error(`${what} failed (HTTP ${res.status})`);
  return res;
}
const unxml = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

const MAX_REDIRECTS = 3;
const isRedirect = (res: Response): boolean =>
  res.type === 'opaqueredirect' ||
  (res.status >= 300 && res.status < 400 && res.headers.has('location'));

/**
 * Where a redirect from `from` points and its status (0 when hidden), or null when that can't be
 * found out. Browsers hide the Location of a `redirect: 'manual'` reply (an opaque redirect), so
 * ask again with no login and no body and let the browser follow: a destination on another origin
 * learns only the address.
 */
async function redirectTarget(
  res: Response,
  from: string,
  fetcher: Fetch,
): Promise<{ url: string; status: number } | null> {
  if (res.type !== 'opaqueredirect')
    return { url: new URL(res.headers.get('location') ?? '', from).href, status: res.status };
  try {
    const probe = await fetcher(from, { method: 'HEAD', credentials: 'omit', redirect: 'follow' });
    return probe.redirected && probe.url ? { url: probe.url, status: 0 } : null;
  } catch {
    return null; // e.g. CORS refused at an origin the extension has no access to
  }
}

const READS = new Set(['GET', 'HEAD', 'PROPFIND']);
const leaf = (u: string): string => new URL(u).pathname.replace(/\/+$/, '').split('/').pop() ?? '';
/**
 * Reads are safe to repeat anywhere on the server. A PUT, DELETE or MKCOL is repeated on 307/308
 * (same request, new place), never on 303 (see other: the server may already have acted), and
 * otherwise (301/302, or hidden status) only when the resource name is unchanged, so a DELETE
 * redirected to the folder is never sent to the folder.
 */
function mayRepeat(method: string, status: number, from: string, to: string): boolean {
  if (READS.has(method.toUpperCase())) return true;
  if (status === 303) return false;
  return status === 307 || status === 308 || leaf(from) === leaf(to);
}

/**
 * Sends a Basic-auth request without ever letting the browser follow a redirect with the login:
 * older browsers forward Authorization to whatever origin they are redirected to. `redirect: 'manual'`
 * (not 'error') so a redirect can be told apart from a network failure and explained; same-origin
 * redirects are followed here, with the login, and anything else stops before the login is sent.
 */
function sameOriginFetch(origin: string, fetcher: Fetch): Fetch {
  return async (u, init) => {
    let url = String(u);
    for (let hop = 0; ; hop++) {
      // No cookies: Nextcloud rejects (401, CSRF) a Basic-auth call that also carries a logged-in session.
      const res = await fetcher(url, { ...init, credentials: 'omit', redirect: 'manual' });
      if (!isRedirect(res)) return res;
      if (hop >= MAX_REDIRECTS) throw new Error('WebDAV server redirected too many times');
      const next = await redirectTarget(res, url, fetcher);
      if (!next)
        throw new Error(
          'WebDAV server redirected the request and its new address couldn’t be checked, so the login was not sent. Enter the folder’s final address',
        );
      const to = new URL(next.url).origin;
      if (to !== origin)
        throw new Error(
          `WebDAV server redirected to ${to}, which is not the configured server; the login was not sent. Enter the folder’s final address`,
        );
      if (!mayRepeat(init?.method ?? 'GET', next.status, url, next.url))
        throw new Error(
          'WebDAV server redirected the request to another address, so it was not repeated there. Enter the folder’s final address',
        );
      url = next.url;
    }
  };
}

export function webdavTarget(c: WebDavConfig, fetcher: Fetch = fetch): BackupTarget {
  const base = c.url.replace(/\/+$/, '');
  let origin = ''; // an invalid URL fails at fetch time, as before; any redirect then stops
  try {
    origin = new URL(base).origin;
  } catch {}
  const f = sameOriginFetch(origin, fetcher);
  const cred = new TextEncoder().encode(`${c.user}:${c.password}`);
  const auth = { Authorization: `Basic ${btoa(String.fromCharCode(...cred))}` };
  const file = (name: string) => `${base}/${encodeURIComponent(name)}`;
  const put = (name: string, bytes: Uint8Array) =>
    f(file(name), {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      body: bytes as BodyInit,
    });
  return {
    async put(name, bytes) {
      let res = await put(name, bytes);
      if (res.status === 404 || res.status === 409) {
        // The folder may not exist yet; create it (one level) and retry once.
        await f(base, { method: 'MKCOL', headers: auth });
        res = await put(name, bytes);
      }
      await ok(res, 'WebDAV upload');
    },
    async list() {
      const res = await ok(
        await f(base, {
          method: 'PROPFIND',
          headers: { ...auth, Depth: '1', 'Content-Type': 'application/xml' },
        }),
        'WebDAV listing',
      );
      const names: string[] = [];
      for (const m of (await res.text()).matchAll(/<(?:\w+:)?href>([^<]+)<\/(?:\w+:)?href>/gi)) {
        const seg =
          unxml(m[1] ?? '')
            .replace(/\/+$/, '')
            .split('/')
            .pop() ?? '';
        try {
          names.push(decodeURIComponent(seg));
        } catch {}
      }
      return names;
    },
    async delete(name) {
      await ok(await f(file(name), { method: 'DELETE', headers: auth }), 'WebDAV delete');
    },
    async get(name) {
      const res = await ok(
        await f(file(name), { method: 'GET', headers: auth }),
        'WebDAV download',
      );
      return readBody(res);
    },
  };
}

export function s3Target(
  c: S3Config,
  f: Fetch = fetch,
  now: () => Date = () => new Date(),
): BackupTarget {
  const prefix = c.prefix
    .replace(/^\/+/, '')
    .replace(/([^/])$/, '$1/')
    .replace(/^\/$/, '');
  const root = `${c.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(c.bucket)}`;
  const key = (name: string) => `${prefix}${name}`;
  const objectUrl = (name: string) =>
    new URL(`${root}/${key(name).split('/').map(encodeURIComponent).join('/')}`);
  async function send(method: string, url: URL, body?: Uint8Array): Promise<Response> {
    const headers = await signRequest({
      method,
      url,
      region: c.region,
      accessKey: c.accessKey,
      secretKey: c.secretKey,
      payloadHash: await sha256Hex(body ?? ''),
      date: now(),
    });
    return f(url.toString(), { method, headers, body: body as BodyInit | undefined });
  }
  return {
    async put(name, bytes) {
      await ok(await send('PUT', objectUrl(name), bytes), 'S3 upload');
    },
    async list() {
      const url = new URL(`${root}/`);
      url.searchParams.set('list-type', '2');
      url.searchParams.set('prefix', prefix);
      const res = await ok(await send('GET', url), 'S3 listing');
      return [...(await res.text()).matchAll(/<Key>([^<]+)<\/Key>/g)]
        .map((m) => unxml(m[1] ?? ''))
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
    },
    async delete(name) {
      await ok(await send('DELETE', objectUrl(name)), 'S3 delete');
    },
    async get(name) {
      const res = await ok(await send('GET', objectUrl(name)), 'S3 download');
      return readBody(res);
    },
  };
}

/** Whether a server address the user typed sends login and data unencrypted (http://). */
export function isPlainHttp(address: string): boolean {
  try {
    return new URL(address.trim()).protocol === 'http:';
  } catch {
    return false;
  }
}
