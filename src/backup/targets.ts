import { BackupError, MAX_BACKUP_BYTES, readBody } from './codec';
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
  open?<T extends { ok: boolean; needsPassphrase?: boolean }>(
    name: string,
    open: (bytes: Uint8Array) => Promise<T>,
    check?: () => Promise<void>,
  ): Promise<T>;
}

export interface WebDavConfig {
  /** Folder URL, e.g. https://cloud.example.com/remote.php/dav/files/me/Backups */
  url: string;
  user: string;
  password: string;
}
export interface OxiCloudConfig {
  /** Server base, e.g. https://cloud.example.com/office */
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
  if (!res.ok) rejectResponse(res, `${what} failed (HTTP ${res.status})`);
  return res;
}

function rejectResponse(res: Response, message: string): never {
  void res.body?.cancel().catch(() => {});
  throw new Error(message);
}

function requestDeadline(ms: number, until: number): AbortSignal {
  const remaining = until - performance.now();
  if (remaining <= 0) throw new DOMException('The server took too long to respond', 'TimeoutError');
  return AbortSignal.timeout(Math.min(ms, Math.ceil(remaining)));
}
const basicAuth = ({ user, password }: Pick<WebDavConfig, 'user' | 'password'>) => {
  const cred = new TextEncoder().encode(`${user}:${password}`);
  return { Authorization: `Basic ${btoa(String.fromCharCode(...cred))}` };
};

type Auth = ReturnType<typeof basicAuth>;

// XML parsing is synchronous in the worker. Bound its input separately from backup downloads.
const PROPFIND_BYTES = 1024 * 1024;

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
  requireDavPath(res, url, what);
  if (depth === '0' && res.status === 404) {
    void res.body?.cancel().catch(() => {});
    return;
  }
  await ok(res, what);
  if (res.status !== 207) {
    void res.body?.cancel().catch(() => {});
    return [];
  }
  try {
    const bytes = await readBody(res, PROPFIND_BYTES, signal);
    // XML allows UTF-16 only with a byte order mark; anything else must be valid UTF-8.
    const bom = (bytes[0] ?? 0) * 256 + (bytes[1] ?? 0);
    const encoding = bom === 0xfeff ? 'utf-16be' : bom === 0xfffe ? 'utf-16le' : 'utf-8';
    return davResources(new TextDecoder(encoding, { fatal: true }).decode(bytes));
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof BackupError) throw new Error(`${what} exceeds 1 MiB`);
    throw new Error(`${what} could not be read`);
  }
}

function davPath(href: string, base: URL, allowQuery = false): string[] | null | undefined {
  if (!href || /[\\\p{Cc}]/u.test(href)) return;
  let pathname: string;
  try {
    const u = new URL(href, base);
    if (
      u.protocol !== base.protocol ||
      u.origin !== base.origin ||
      u.username ||
      u.password ||
      (!allowQuery && u.search) ||
      u.hash
    )
      return;
    pathname = u.pathname;
  } catch {
    return;
  }
  try {
    const parts = pathname.split('/').slice(1).map(decodeURIComponent);
    if (!parts.some((part) => /[/\\\p{Cc}]/u.test(part))) return parts;
  } catch {
    // Alias inference may skip a same-origin href whose percent escapes cannot decode as UTF-8.
    if (!/%(?![\da-f]{2})/i.test(pathname)) return null;
  }
}

/** True when the response came from another address than the one requested (a followed redirect). */
function moved(res: Response, requested: string): boolean {
  if (res.redirected) return true;
  if (!res.url) return false;
  try {
    return res.url !== new URL(requested).href;
  } catch {
    return true;
  }
}

function requireDavPath(res: Response, requested: string, what: string): string[] {
  // Injected fetchers can return a constructed Response, which has no network URL.
  const final = res.url || (res.type === 'default' && !res.redirected ? requested : '');
  const path = davPath(final, new URL(requested), moved(res, requested));
  if (!path || res.headers.has('content-range'))
    rejectResponse(res, `${what} returned an unexpected address or partial response`);
  return path;
}

const samePath = (a: string[], b: string[]) =>
  a.length === b.length && a.every((part, index) => part === b[index]);

const DAV_REQUEST_MS = 30_000;

const MAX_REDIRECTS = 3;
const isRedirect = (res: Response): boolean =>
  res.type === 'opaqueredirect' ||
  (res.status >= 300 && res.status < 400 && res.headers.has('location'));

/**
 * Where a redirect from `from` points and its status (0 when hidden), or null when that can't be
 * found out. Browsers hide the Location of a `redirect: 'manual'` reply (an opaque redirect), so
 * ask again with no login and no body and let the browser follow: a destination on another origin
 * learns only the address. The answer to a login-free request may differ from the real one (a
 * login page instead of the file), so the probe's address is `verified` only when it, too, asks
 * for the login (401/403).
 */
async function redirectTarget(
  res: Response,
  from: string,
  fetcher: Fetch,
  signal?: AbortSignal | null,
): Promise<{ url: string; status: number; verified: boolean } | null> {
  if (res.type !== 'opaqueredirect') {
    try {
      return {
        url: new URL(res.headers.get('location') ?? '', from).href,
        status: res.status,
        verified: true,
      };
    } catch {
      return null;
    }
  }
  try {
    signal?.throwIfAborted();
    const probe = await fetcher(from, {
      method: 'HEAD',
      credentials: 'omit',
      redirect: 'follow',
      signal,
    });
    signal?.throwIfAborted(); // a late answer still counts as a missed deadline
    if (!probe.redirected || !probe.url) return null;
    return { url: probe.url, status: 0, verified: probe.status === 401 || probe.status === 403 };
  } catch {
    signal?.throwIfAborted(); // a missed deadline is not an address that couldn't be checked
    return null; // e.g. CORS refused at an origin the extension has no access to
  }
}

const READS = new Set(['GET', 'HEAD', 'PROPFIND']);
/**
 * Reads are safe to repeat anywhere on the server. A PUT, DELETE or MKCOL is repeated only on a
 * visible 307/308, which promise the same request at the new place. Never on 303 or 301/302 (the
 * server may already have acted, or meant another resource) and never when the browser hides the
 * status: a DELETE must not reach a resource the server didn't name for it.
 */
function mayRepeat(method: string, status: number): boolean {
  return READS.has(method.toUpperCase()) || status === 307 || status === 308;
}

/**
 * Sends a credentialed request without ever letting the browser follow a redirect with the
 * login: older browsers forward Authorization (and a 307/308 forwards the body) to whatever
 * origin they are redirected to. `redirect: 'manual'` (not 'error') so a redirect can be told
 * apart from a network failure and explained; same-origin redirects are followed here, with the
 * login, and anything else stops before the login is sent. `origin` is the configured server;
 * without it, each request's own origin is the only one it may be redirected within.
 */
export function sameOriginFetch(
  fetcher: Fetch,
  {
    origin,
    server,
    hint,
    showRedirectHost,
  }: { origin?: string; server: string; hint: string; showRedirectHost?: boolean },
): Fetch {
  return async (u, init) => {
    let url = String(u);
    let home = origin;
    if (home === undefined)
      try {
        home = new URL(url).origin;
      } catch {
        home = ''; // fails at fetch time; any redirect then stops
      }
    for (let hop = 0; ; hop++) {
      init?.signal?.throwIfAborted();
      // No cookies: Nextcloud rejects (401, CSRF) a Basic-auth call that also carries a logged-in session.
      const res = await fetcher(url, { ...init, credentials: 'omit', redirect: 'manual' });
      if (!isRedirect(res)) return res;
      if (hop >= MAX_REDIRECTS) throw new Error(`${server} redirected too many times`);
      const next = await redirectTarget(res, url, fetcher, init?.signal);
      const unchecked = `${server} redirected the request and its new address couldn’t be checked, so the login was not sent. ${hint}`;
      if (!next) throw new Error(unchecked);
      const destination = new URL(next.url);
      const to = destination.origin;
      if (to !== home)
        throw new Error(
          `${server} redirected to ${to}, which is not the configured server; the login was not sent. ${hint}`,
        );
      if (!mayRepeat(init?.method ?? 'GET', next.status))
        throw new Error(
          `${server} redirected the request to ${showRedirectHost ? destination.host : 'another address'}, so it was not repeated there. ${hint}`,
        );
      if (!next.verified) {
        if (showRedirectHost)
          throw new Error(
            `${server} redirected to ${destination.host}, but its new address couldn’t be checked, so the login was not sent. ${hint}`,
          );
        throw new Error(unchecked);
      }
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
  // The login never follows a redirect off the configured origin (#63); same-origin hops are
  // repeated here with the login and return the final hop's response.
  const f = beforeDeadline(
    sameOriginFetch(fetcher, {
      origin,
      server: 'WebDAV server',
      hint: 'Enter the folder’s final address',
    }),
  );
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
      if (moved(res, String(u)) && davPath(res.url, new URL(`${base}/`), true)) {
        const url = new URL(res.url, `${base}/`);
        at = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
      }
      return res;
    };
    const resources =
      (await propfind(
        follow,
        base,
        auth,
        '1',
        'WebDAV listing',
        undefined,
        AbortSignal.timeout(DAV_REQUEST_MS),
      )) ?? [];
    const folder = new URL(`${at}/`);
    let parent = davPath(folder.href, folder)?.slice(0, -1);
    const pathOf = (href: string) => {
      const p = davPath(href, folder);
      return p?.at(-1) === '' ? p.slice(0, -1) : p;
    };
    // An alias may answer with its canonical folder's hrefs and no redirect (dev listed them).
    // Require one same-origin collection containing the usable hrefs and a backup. Reads use the alias.
    if (
      parent &&
      !resources.some((r) => {
        const path = pathOf(r.href);
        return path && parent && samePath(path, parent);
      }) &&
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
            return p === null || (p && (o === r || samePath(p.slice(0, -1), self)));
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
  const get = (url: string, signal?: AbortSignal) =>
    f(url, { method: 'GET', headers: auth, signal });
  const readUrl = (name: string) => `${readBase}/${encodeURIComponent(name)}`;
  async function open<T extends { ok: boolean; needsPassphrase?: boolean }>(
    name: string,
    decode: (bytes: Uint8Array) => Promise<T>,
    check?: () => Promise<void>,
  ): Promise<T> {
    if (!BACKUP_FILE.test(name)) throw new Error('Not a backup file name');
    const expires = performance.now() + 2 * DAV_REQUEST_MS;
    const download = async (url: string) => {
      const signal = requestDeadline(DAV_REQUEST_MS, expires);
      const res = await ok(await get(url, signal), 'WebDAV download');
      const path = requireDavPath(res, url, 'WebDAV download');
      if (res.status !== 200 || path.at(-1) !== name)
        rejectResponse(res, 'WebDAV download did not return the complete backup file');
      return readBody(res, MAX_BACKUP_BYTES, signal);
    };
    const urls = new Set([new URL(readUrl(name)).href, new URL(file(name)).href]);
    let best: T | undefined;
    let lastError: unknown;
    for (const url of urls) {
      await check?.();
      const bytes = await download(url).catch((err: unknown) => {
        lastError = err;
        return undefined;
      });
      if (!bytes) continue;
      const result = await decode(bytes);
      if (result.ok) return result;
      if (!best?.needsPassphrase) best = result;
    }
    if (best) return best;
    throw lastError;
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
    async get(name, signal) {
      const first = readUrl(name);
      const read = async (url: string) =>
        readBody(await ok(await get(url, signal), 'WebDAV download'), MAX_BACKUP_BYTES, signal);
      try {
        return await read(first);
      } catch (err) {
        if (first === file(name) || signal?.aborted) throw err;
        return read(file(name));
      }
    },
    open,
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
    ) {
      const path = u.pathname.replace(/\/+$/, '');
      // Check the endpoint first so a mount ending in /files survives /files/webdav.
      if (path.endsWith('/webdav')) return u.origin + path.slice(0, -'/webdav'.length);
      // A pasted /files/… link points into the web UI, below the server's mount path.
      return u.origin + path.replace(/\/files\/[^/]+$/, '');
    }
  } catch {}
  return null;
}

function oxicloudLocation(c: OxiCloudConfig) {
  const server = oxicloudOrigin(c.server);
  if (!server) throw new Error('Enter a valid OxiCloud server address without credentials');
  const dirs = c.folder
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/');
  if (
    dirs[0]?.toLowerCase() === '@drive' ||
    dirs.some((s) => !s || s === '.' || s === '..' || /%[\da-f]{2}|[\\\p{Cc}]/iu.test(s))
  )
    throw new Error('Enter a folder inside your OxiCloud personal drive');
  const root = new URL(`${server}/webdav/`);
  const url = root.href + dirs.map(encodeURIComponent).join('/');
  return { root, url, folderName: dirs[0] };
}

export function oxicloudUrl(c: OxiCloudConfig): string {
  return oxicloudLocation(c).url;
}

export function oxicloudTarget(c: OxiCloudConfig, hasAccess: () => Promise<boolean>): BackupTarget {
  const { root, url, folderName } = oxicloudLocation(c);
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
    const driveName = personal?.displayName.trim();
    if (!driveName)
      throw new Error(
        'OxiCloud drive layout could not be verified. Use the default personal-drive WebDAV layout.',
      );
    // OxiCloud reads a first segment equal to the drive-root name as an old bookmark that already
    // names the drive (`/webdav/Personal/x` is `<drive root>/x`, not `<drive root>/Personal/x`), so
    // a folder named like the drive would write and list somewhere other than the folder entered.
    // It matches case-sensitively, so only padding is ignored here.
    if (folderName?.trim() === driveName) {
      if (folderName !== driveName)
        throw new Error(
          'The first OxiCloud folder name has leading or trailing spaces. Without them, it matches the personal drive root. Choose a different folder name.',
        );
      throw new Error('Choose a folder inside the OxiCloud personal drive, below its root.');
    }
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

export const S3_PAGE_MS = 20_000;
const S3_LIST_MS = 60_000;
const S3_PAGE_BYTES = 16 * 1024 ** 2;

export function s3Target(
  c: S3Config,
  fetcher: Fetch = fetch,
  now: () => Date = () => new Date(),
): BackupTarget {
  // The signature names the host it was made for, but it is still a login: it must not follow
  // a redirect to another origin (#63).
  const f = beforeDeadline(
    sameOriginFetch(fetcher, {
      server: 'S3 endpoint',
      hint: 'Check the endpoint and region',
      showRedirectHost: true,
    }),
  );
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
      const expires = performance.now() + S3_LIST_MS;
      let token: string | undefined;
      let pages = 0;
      try {
        // 100 pages of up to 1,000 keys each; backups are never deleted, so prefixes keep growing.
        while (pages < 100) {
          const url = new URL(`${root}/`);
          url.searchParams.set('list-type', '2');
          url.searchParams.set('prefix', prefix);
          if (token) url.searchParams.set('continuation-token', token);
          const signal = requestDeadline(S3_PAGE_MS, expires);
          const res = await ok(await send('GET', url, signal), 'S3 listing');
          if (res.status !== 200 || res.headers.has('content-range'))
            rejectResponse(res, 'the S3 server returned a partial listing');
          const bytes = await readBody(res, S3_PAGE_BYTES, signal);
          const page = s3ListPage(bytes, res.headers.get('content-type'), !pages);
          pages++;
          for (const k of page.keys) {
            if (k.startsWith(prefix)) names.add(k.slice(prefix.length));
          }
          if (page.truncated !== 'true' && page.truncated !== 'false')
            throw new Error('the S3 server returned a listing that could not be read');
          if (page.truncated === 'false') return [...names];
          const next = page.next;
          if (!next) throw new Error('S3 listing was cut short without a continuation token');
          if (tokens.has(next)) throw new Error('S3 listing repeated a continuation token');
          tokens.add(next);
          token = next;
        }
        throw new Error('The S3 folder has too many files to list');
      } catch (err) {
        const why =
          err instanceof DOMException && err.name === 'TimeoutError'
            ? 'the S3 server took too long to list backups'
            : err instanceof Error
              ? err.message
              : 'S3 listing failed';
        if (!pages)
          throw new Error(
            `S3 listing error: ${why}. Use the provider’s file browser to download a backup, then choose Restore full backup… to restore it locally.`,
          );
        warn?.(
          `This list may be incomplete because ${why}. Use the provider’s file browser to find older backups, or choose a narrower prefix.`,
        );
        return [...names];
      }
    },
    async get(name, signal) {
      const res = await ok(await send('GET', objectUrl(name), signal), 'S3 download');
      return readBody(res, MAX_BACKUP_BYTES, signal);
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
