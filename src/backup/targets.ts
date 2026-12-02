import { readBody } from './codec';
import { davResources, s3ListPage } from './listing-xml';
import { BACKUP_FILE } from './retention';
import { sha256Hex, signRequest } from './sigv4';

/** `signal` is the caller's deadline: once aborted, no further request is sent. */
export interface BackupTarget {
  put(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Names worth trying to restore. Nothing deletes from a target: every copy stays. */
  /** `warn` hears why a listing that still returned names may be incomplete. */
  list?(warn?: (message: string) => void): Promise<string[]>;
  /** Reads one backup back: the check after an upload, and restoring from the server. */
  get?(name: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Restore can validate each candidate before falling back to the configured folder. */
  open?<T>(
    name: string,
    open: (bytes: Uint8Array) => Promise<T>,
    accept: (result: T) => boolean,
  ): Promise<T>;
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

/** Checks the deadline right before every request, after whatever the caller awaited. */
export const beforeDeadline =
  (f: Fetch): Fetch =>
  async (u, init) => {
    init?.signal?.throwIfAborted();
    return f(u, init);
  };

/** Secrets must never reach logs or the UI, so errors carry only the verb and status. */
async function ok(res: Response, what: string): Promise<Response> {
  if (!res.ok) throw new Error(`${what} failed (HTTP ${res.status})`);
  return res;
}
const NAMED: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const unxml = (s: string): string =>
  s.replace(/&(?:#x([\da-fA-F]+)|#(\d+)|(lt|gt|quot|apos|amp));/g, (m, hex, dec, name) => {
    if (name) return NAMED[name] ?? m;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });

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
  signal?: AbortSignal,
) {
  const res = await f(url, {
    method: 'PROPFIND',
    headers: { ...auth, Depth: depth, 'Content-Type': 'application/xml' },
    body: `<propfind xmlns="DAV:"><prop>${props}</prop></propfind>`,
    signal,
  });
  if (depth === '0' && res.status === 404) return;
  await ok(res, what);
  if (res.status !== 207) return [];
  try {
    const bytes = await readBody(res);
    // XML allows UTF-16 only with a byte order mark; anything else must be valid UTF-8.
    const bom = (bytes[0] ?? 0) * 256 + (bytes[1] ?? 0);
    const encoding = bom === 0xfeff ? 'utf-16be' : bom === 0xfffe ? 'utf-16le' : 'utf-8';
    return davResources(new TextDecoder(encoding, { fatal: true }).decode(bytes));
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
  const f = beforeDeadline((u, init) => fetcher(u, { ...init, credentials: 'omit' }));
  const base = c.url.replace(/\/+$/, '');
  const auth = basicAuth(c);
  const file = (name: string) => `${base}/${encodeURIComponent(name)}`;
  // Restore tries the same-origin folder its listing resolved to first.
  let readBase = base;
  /** Also admits direct backup files whose type the server withheld. */
  async function fileNames() {
    let at = base;
    // A same-origin listing redirect can name the folder that holds the files.
    const follow: Fetch = async (u, init) => {
      const res = await f(u, init);
      if (res.redirected && davPath(res.url, new URL(`${base}/`))) at = res.url.replace(/\/+$/, '');
      return res;
    };
    const resources = (await propfind(follow, base, auth, '1', 'WebDAV listing')) ?? [];
    const folder = new URL(`${at}/`);
    let parent = davPath(folder.href, folder)?.slice(0, -1);
    const pathOf = (href: string) => {
      const p = davPath(href, folder);
      return p?.at(-1) === '' ? p.slice(0, -1) : p;
    };
    // An alias may answer with its canonical folder's hrefs and no redirect (dev listed them).
    // Accept one same-origin collection that holds every other href and a backup; reads still use
    // the alias, so they stay under the configured folder.
    if (
      parent &&
      !resources.some((r) => samePath(pathOf(r.href) ?? [], parent ?? [])) &&
      resources.some((r) => BACKUP_FILE.test(pathOf(r.href)?.at(-1) ?? ''))
    ) {
      const selves = resources.flatMap((r) => {
        // RFC 4918 lets a collection href omit its trailing slash; dev also listed one whose
        // type was withheld. A file-typed self never qualifies.
        const self = r.collection || r.untyped ? pathOf(r.href) : undefined;
        const holdsAll =
          self &&
          resources.every((o) => {
            const p = pathOf(o.href);
            return p && (o === r || samePath(p.slice(0, -1), self));
          }) &&
          resources.some((o) => o !== r && BACKUP_FILE.test(pathOf(o.href)?.at(-1) ?? ''));
        return holdsAll ? [self] : [];
      });
      if (selves.length === 1) parent = selves[0];
    }
    const candidates = new Map<string, boolean>();
    let folderSeen = false;
    let incomplete = false;
    for (const r of resources) {
      const resolved = davPath(r.href, folder);
      const trailingSlash = resolved?.at(-1) === '';
      const parts = trailingSlash ? resolved?.slice(0, -1) : resolved;
      // An untyped self href (dev listed it as an empty folder) only proves the folder answered.
      if (
        parent &&
        parts &&
        samePath(parts, parent) &&
        (r.collection || r.untyped) &&
        !folderSeen
      ) {
        folderSeen = true;
        continue;
      }
      const name = parts?.at(-1);
      if (!parent || !parts || !name || !samePath(parts.slice(0, -1), parent)) {
        incomplete = true;
        continue;
      }
      const duplicate = candidates.has(name);
      const file =
        !duplicate && !trailingSlash && (r.file || (r.untyped && BACKUP_FILE.test(name)));
      if (duplicate || (!file && !r.collection)) incomplete = true;
      candidates.set(name, file);
    }
    // An incomplete listing can still provide verified backups for restore.
    if (
      (incomplete || (!folderSeen && candidates.size === 0)) &&
      ![...candidates].some(([name, file]) => file && BACKUP_FILE.test(name))
    ) {
      throw new Error('WebDAV listing could not be read');
    }
    readBase = at;
    return [...candidates].flatMap(([name, file]) => (file ? [name] : []));
  }
  const put = (name: string, bytes: Uint8Array, signal?: AbortSignal) =>
    f(file(name), {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      body: bytes as BodyInit,
      signal,
    });
  async function read<T>(
    name: string,
    open: (bytes: Uint8Array) => T | Promise<T>,
    accept: (result: T) => boolean,
    signal?: AbortSignal,
  ): Promise<T> {
    const folder = readBase;
    const download = async (url: string) =>
      readBody(await ok(await f(url, { method: 'GET', headers: auth, signal }), 'WebDAV download'));
    const fromAlias = () => download(file(name));
    let bytes: Uint8Array;
    try {
      bytes = await download(`${folder}/${encodeURIComponent(name)}`);
    } catch (err) {
      if (folder === base || signal?.aborted) throw err;
      return open(await fromAlias());
    }
    const result = await open(bytes);
    if (folder === base || signal?.aborted || accept(result)) return result;
    // Keep the validation error if the alias cannot be read either.
    const alias = await fromAlias().catch(() => undefined);
    return alias ? open(alias) : result;
  }
  return {
    async put(name, bytes, signal) {
      // A ? or # would put the name outside the path, and the PUT could replace another file.
      if (/[?#]/.test(base)) throw new Error('Enter a WebDAV folder address without ? or #');
      let res = await put(name, bytes, signal);
      if (res.status === 404 || res.status === 409) {
        // The folder may not exist yet; create it (one level) and retry once.
        await f(base, { method: 'MKCOL', headers: auth, signal });
        res = await put(name, bytes, signal);
      }
      await ok(res, 'WebDAV upload');
    },
    list: fileNames,
    get: (name, signal) =>
      read(
        name,
        (bytes) => bytes,
        () => true,
        signal,
      ),
    open: read,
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
    init?.signal?.throwIfAborted();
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
  async function verifyLayout(signal?: AbortSignal | null) {
    async function collection(at: URL, prop: string) {
      const resources =
        (await propfind(
          send,
          at.href,
          auth,
          '0',
          'OxiCloud drive layout check',
          `<resourcetype/>${prop}`,
          signal ?? undefined,
        )) ?? [];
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
    layout ??= verifyLayout(init?.signal).catch((error) => {
      layout = undefined;
      throw error;
    });
    await layout;
    return send(u, init);
  });
}

/** Time limit for each S3 listing page after the first. */
export const S3_PAGE_MS = 20_000;

export function s3Target(
  c: S3Config,
  fetcher: Fetch = fetch,
  now: () => Date = () => new Date(),
): BackupTarget {
  const f = beforeDeadline(fetcher);
  const prefix = c.prefix
    .replace(/^\/+/, '')
    .replace(/([^/])$/, '$1/')
    .replace(/^\/$/, '');
  const root = `${c.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(c.bucket)}`;
  const key = (name: string) => `${prefix}${name}`;
  const objectUrl = (name: string) =>
    new URL(`${root}/${key(name).split('/').map(encodeURIComponent).join('/')}`);
  async function send(
    method: string,
    url: URL,
    signal?: AbortSignal,
    body?: Uint8Array,
  ): Promise<Response> {
    const headers = await signRequest({
      method,
      url,
      region: c.region,
      accessKey: c.accessKey,
      secretKey: c.secretKey,
      payloadHash: await sha256Hex(body ?? ''),
      date: now(),
    });
    return f(url.toString(), {
      method,
      headers,
      body: body as BodyInit | undefined,
      signal,
    });
  }
  return {
    async put(name, bytes, signal) {
      // A ? or # would put the key outside the path, and every PUT could replace one object.
      if (/[?#]/.test(root)) throw new Error('Enter an S3 endpoint address without ? or #');
      await ok(await send('PUT', objectUrl(name), signal, bytes), 'S3 upload');
    },
    async list(warn) {
      // A repeated token or overlapping pages can name a key twice; the picker keys rows by name.
      const names = new Set<string>();
      const tokens = new Set<string>();
      let pages = 0;
      try {
        // 100 pages of up to 1,000 keys each; backups are never deleted, so prefixes keep growing.
        while (pages < 100) {
          const url = new URL(`${root}/`);
          url.searchParams.set('list-type', '2');
          url.searchParams.set('prefix', prefix);
          const token = [...tokens].at(-1);
          if (token) url.searchParams.set('continuation-token', token);
          // Earlier pages already offer backups, so a slow later page must not hold them back.
          const signal = token ? AbortSignal.timeout(S3_PAGE_MS) : undefined;
          const text = await (await ok(await send('GET', url, signal), 'S3 listing')).text();
          pages++;
          const page = s3ListPage(text);
          // An unreadable page can still offer recoverable names, but it cannot direct pagination.
          const keys =
            page?.keys ??
            Array.from(text.matchAll(/<Key>([^<]+)<\/Key>/g), (m) => unxml(m[1] ?? ''));
          for (const k of keys) {
            if (k.startsWith(prefix)) names.add(k.slice(prefix.length));
          }
          if (page?.truncated !== 'true' && page?.truncated !== 'false')
            throw new Error('the S3 server returned a listing that could not be read');
          if (page.truncated === 'false') return [...names];
          const next = page.next;
          if (!next) throw new Error('S3 listing was cut short without a continuation token');
          if (tokens.has(next)) throw new Error('S3 listing repeated a continuation token');
          tokens.add(next);
        }
        throw new Error(
          'The S3 folder has too many files to list. Move older backups to another prefix',
        );
      } catch (err) {
        if (!pages) throw err;
        const why =
          err instanceof DOMException && err.name === 'TimeoutError'
            ? 'the S3 server took too long to list more files'
            : err instanceof Error
              ? err.message
              : 'S3 listing failed';
        warn?.(`This list may be incomplete: ${why}.`);
        return [...names];
      }
    },
    async get(name, signal) {
      const res = await ok(await send('GET', objectUrl(name), signal), 'S3 download');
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
