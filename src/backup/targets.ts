import { readBody } from './codec';
import { BACKUP_FILE } from './retention';
import { sha256Hex, signRequest } from './sigv4';
import { davResources } from './webdav-properties';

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
export interface OxiCloudConfig {
  /** Origin only, e.g. https://cloud.example.com */
  server: string;
  user: string;
  /** An app password: OxiCloud refuses the account password over WebDAV. */
  password: string;
  /** Folder inside the user's own drive. */
  folder: string;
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

const basicAuth = ({ user, password }: Pick<WebDavConfig, 'user' | 'password'>) => {
  const cred = new TextEncoder().encode(`${user}:${password}`);
  return { Authorization: `Basic ${btoa(String.fromCharCode(...cred))}` };
};

type Auth = ReturnType<typeof basicAuth>;

async function propfind(
  f: Fetch,
  url: string,
  auth: Auth,
  depth: '0' | '1',
  what: string,
  props = '<resourcetype/>',
) {
  const res = await f(url, {
    method: 'PROPFIND',
    headers: { ...auth, Depth: depth, 'Content-Type': 'application/xml' },
    body: `<propfind xmlns="DAV:"><prop>${props}</prop></propfind>`,
  });
  if (depth === '0' && res.status === 404) return [];
  await ok(res, what);
  if (res.status !== 207) return [];
  try {
    return davResources(new TextDecoder('utf-8', { fatal: true }).decode(await readBody(res)));
  } catch {
    throw new Error(`${what} could not be read`);
  }
}

function davPath(href: string, base: URL): string[] | undefined {
  if (!href || /[\\\p{Cc}]/u.test(href)) return;
  try {
    const u = new URL(href, base);
    if (u.origin !== base.origin || u.username || u.password || u.search || u.hash) return;
    const parts = u.pathname.split('/').slice(1).map(decodeURIComponent);
    if (!parts.some((part) => part.includes('/') || part.includes('\\'))) return parts;
  } catch {}
}

const samePath = (a: string[], b: string[]) =>
  a.length === b.length && a.every((part, index) => part === b[index]);

export function webdavTarget(c: WebDavConfig, fetcher: Fetch = fetch): BackupTarget {
  // No cookies: Nextcloud rejects (401, CSRF) a Basic-auth call that also carries a logged-in session.
  const f: Fetch = (u, init) => fetcher(u, { ...init, credentials: 'omit' });
  const base = c.url.replace(/\/+$/, '');
  const auth = basicAuth(c);
  const file = (name: string) => `${base}/${encodeURIComponent(name)}`;
  async function classifiedFiles(url: string, depth: '0' | '1') {
    const resources = await propfind(f, url, auth, depth, 'WebDAV listing');
    const folder = new URL(`${base}/`);
    const parent = davPath(folder.href, folder)?.slice(0, -1);
    const candidates = new Map<string, boolean>();
    let folderSeen = false;
    let incomplete = false;
    for (const r of resources) {
      const resolved = davPath(r.href, folder);
      const trailingSlash = resolved?.at(-1) === '';
      const parts = trailingSlash ? resolved?.slice(0, -1) : resolved;
      if (parent && parts && samePath(parts, parent) && r.collection && !folderSeen) {
        folderSeen = true;
        continue;
      }
      const name = parts?.at(-1);
      if (!parent || !parts || !name || !samePath(parts.slice(0, -1), parent)) {
        incomplete = true;
        continue;
      }
      const duplicate = candidates.has(name);
      const file = !duplicate && !trailingSlash && r.file;
      if (duplicate || (!file && !r.collection)) incomplete = true;
      candidates.set(name, file);
    }
    // An incomplete listing can still provide verified backups.
    if (
      depth === '1' &&
      (incomplete || (!folderSeen && candidates.size === 0)) &&
      ![...candidates].some(([name, file]) => file && BACKUP_FILE.test(name))
    ) {
      throw new Error('WebDAV listing could not be read');
    }
    return candidates;
  }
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
      return [...(await classifiedFiles(base, '1'))].flatMap(([name, file]) =>
        file ? [name] : [],
      );
    },
    async delete(name) {
      if (!BACKUP_FILE.test(name) || !(await classifiedFiles(file(name), '0')).get(name)) return;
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

export function oxicloudOrigin(raw: string): string | null {
  const address = raw.trim();
  try {
    const u = new URL(address);
    if (
      /^https?:\/\/[^/\\?#]/i.test(address) &&
      !/[\\\p{Cc}]/u.test(address) &&
      !u.username &&
      !u.password &&
      !u.hostname.includes('*')
    )
      return u.origin;
  } catch {}
  return null;
}

export function oxicloudUrl(c: OxiCloudConfig): string {
  const origin = oxicloudOrigin(c.server);
  if (!origin) throw new Error('Enter a valid OxiCloud server address without credentials');
  const dirs = c.folder
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/');
  if (
    dirs[0]?.toLowerCase() === '@drive' ||
    dirs.some((s) => !s || s === '.' || s === '..' || /%[\da-f]{2}|[\\\p{Cc}]/iu.test(s))
  )
    throw new Error('Enter a folder inside your OxiCloud personal drive');
  return [origin, 'webdav', ...dirs.map(encodeURIComponent)].join('/');
}

export function oxicloudTarget(c: OxiCloudConfig, hasAccess: () => Promise<boolean>): BackupTarget {
  const url = oxicloudUrl(c);
  const root = new URL('/webdav/', url);
  const drives = new URL('@drive/', root);
  const auth = basicAuth(c);
  const send: Fetch = async (u, init) => {
    if (!(await hasAccess().catch(() => false)))
      throw new Error(
        'OxiCloud origin permission is missing. Grant access in Auto Backup settings.',
      );
    let response: Response;
    try {
      response = await fetch(u, { ...init, credentials: 'omit', redirect: 'manual' });
    } catch {
      throw new Error('OxiCloud request failed. Check the server address and connection.');
    }
    if (
      response.type === 'opaqueredirect' ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    )
      throw new Error('OxiCloud redirected the WebDAV request. Use the server’s direct address.');
    return response;
  };
  async function verifyLayout() {
    async function collection(at: URL, prop: string) {
      const resources = await propfind(
        send,
        at.href,
        auth,
        '0',
        'OxiCloud drive layout check',
        `<resourcetype/>${prop}`,
      );
      const path = davPath(at.href, at)?.slice(0, -1);
      const matches = resources.filter(({ href }) => {
        const actual = davPath(href, at);
        if (!actual || !path) return false;
        return samePath(actual.at(-1) === '' ? actual.slice(0, -1) : actual, path);
      });
      if (matches.length === 1 && matches[0]?.collection) return matches[0];
    }
    const picker = await collection(drives, '<getetag/>');
    const personal =
      picker?.etag === '"root"' ? await collection(root, '<displayname/>') : undefined;
    if (!personal?.displayName.trim())
      throw new Error(
        'OxiCloud drive layout could not be verified. Use the default personal-drive WebDAV layout.',
      );
    if (davPath(url, root)?.[1] === personal.displayName)
      throw new Error('Choose a folder inside the OxiCloud personal drive, below its root.');
  }
  let layout: Promise<void> | undefined;
  return webdavTarget({ ...c, url }, async (u, init) => {
    layout ??= verifyLayout().catch((error) => {
      layout = undefined;
      throw error;
    });
    await layout;
    return send(u, init);
  });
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
