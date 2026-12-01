import { readBody } from './codec';
import { BACKUP_FILE } from './retention';
import { sha256Hex, signRequest } from './sigv4';
import { davResources, type ProvenEncoding, s3ListedKeys } from './webdav-properties';

/** `signal` is the caller's deadline: once aborted, no further request is sent. */
export interface BackupTarget {
  put(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  list?(signal?: AbortSignal): Promise<string[]>;
  /** Names worth trying to restore, when wider than `list`. Never evidence for a delete. */
  listRestorable?(): Promise<string[]>;
  /** Deletes `name` only while it is still the revision `version` that `read` returned. */
  delete?(name: string, signal: AbortSignal | undefined, version: string): Promise<void>;
  /** Reads one backup back, for restoring from the server. */
  get?(name: string, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Cleanup's read: the bytes and the revision they are (none: the copy is never deleted).
   * `count` sees every received chunk, also of a read that fails.
   */
  read?(
    name: string,
    signal?: AbortSignal,
    count?: (bytes: number) => void,
  ): Promise<{ bytes: Uint8Array; version?: string }>;
}

/** A redirect would move a check or a DELETE to a resource the validator never described. */
const isRedirect = (res: Response) =>
  res.type === 'opaqueredirect' || res.redirected || (res.status >= 300 && res.status < 400);
const STRONG_ETAG = /^"[\x21\x23-\x7e]*"$/;
const strongEtag = (res: Response) => {
  const tag = res.headers.get('ETag') ?? '';
  return STRONG_ETAG.test(tag) ? tag : undefined;
};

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

// RFC 9110 §8.3.1 media type, limited to the XML types of RFC 7303; parameters are name=value,
// the value a token or a quoted string. A combined duplicate header has a comma and fails.
const token = "[!#$%&'*+.^_`|~\\w-]+";
const parameter = `[\\t ]*;[\\t ]*(?:(${token})=(${token}|"(?:[\\t !#-\\[\\]-~\\x80-\\xff]|\\\\[\\t -~\\x80-\\xff])*"))?`;
const xmlMediaType = new RegExp(
  `^(?:application|text)/(?:${token}\\+)?xml((?:${parameter})*)[\\t ]*$`,
  'i',
);

/**
 * The encoding a depth-zero answer is proven to use (RFC 7303 §3.2, XML 1.0 §4.3.3): an XML media
 * type whose single optional charset names exactly what the bytes were decoded as. UTF-16 needs
 * its BOM and the plain `utf-16` label. Anything else is no proof; the declaration is checked later.
 */
function provenEncoding(decodedAs: string, contentType: string | null): ProvenEncoding {
  const params = xmlMediaType.exec(contentType ?? '')?.[1];
  if (params === undefined) return;
  const bytes = decodedAs === 'utf-8' ? 'utf-8' : 'utf-16';
  const [charset = bytes, ...more] = [...params.matchAll(new RegExp(parameter, 'g'))]
    .filter(([, name]) => name?.toLowerCase() === 'charset')
    .map(([, , value = '']) =>
      value
        .replace(/^"(.*)"$/, '$1')
        .replace(/\\(.)/g, '$1')
        .toLowerCase(),
    );
  return !more.length && charset === bytes ? bytes : undefined;
}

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
    return davResources(
      new TextDecoder(encoding, { fatal: true }).decode(bytes),
      provenEncoding(encoding, res.headers.get('Content-Type')),
    );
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

/**
 * RFC 3986 §6.2.2 form of an absolute path, or undefined when it is not a plain one. Reserved
 * escapes stay distinct; unreserved escapes and escape case normalize. Raw non-ASCII is mapped
 * as an IRI (UTF-8 escapes). Dot segments, queries and fragments (even empty) are refused.
 */
function exactPath(raw: string): string | undefined {
  const path = raw.replace(/[\u0080-\u{10ffff}]+/gu, encodeURIComponent);
  if (!/^\/(?!\/)(?:[\w\-.~!$&'()*+,;=:@/]|%[\da-fA-F]{2})*$/.test(path)) return;
  const canonical = path.replace(/%([\da-fA-F]{2})/g, (_, hex: string) => {
    const c = String.fromCharCode(Number.parseInt(hex, 16));
    return /[A-Za-z\d\-._~]/.test(c) ? c : `%${hex.toUpperCase()}`;
  });
  if (!canonical.split('/').some((s) => s === '.' || s === '..')) return canonical;
}

/** Whether a DAV href names exactly `want` (or `want` plus a trailing slash), same origin. */
function exactHref(href: string, want: URL): 'same' | 'slash' | undefined {
  const absolute = /^(https?):\/\/([A-Za-z\d.\-:[\]]+)(\/.*)?$/i.exec(href);
  if (absolute) {
    try {
      if (new URL(`${absolute[1]}://${absolute[2]}/`).origin !== want.origin) return;
    } catch {
      return;
    }
  } else if (/^[A-Za-z][\w+.-]*:/.test(href)) return;
  const got = exactPath(absolute ? (absolute[3] ?? '') : href);
  const path = exactPath(want.pathname);
  if (!got || !path) return;
  return got === path ? 'same' : got === `${path}/` ? 'slash' : undefined;
}

const samePath = (a: string[], b: string[]) =>
  a.length === b.length && a.every((part, index) => part === b[index]);

export function webdavTarget(c: WebDavConfig, fetcher: Fetch = fetch): BackupTarget {
  // No cookies: Nextcloud rejects (401, CSRF) a Basic-auth call that also carries a logged-in session.
  const f = beforeDeadline((u, init) => fetcher(u, { ...init, credentials: 'omit' }));
  const base = c.url.replace(/\/+$/, '');
  const auth = basicAuth(c);
  const file = (name: string) => `${base}/${encodeURIComponent(name)}`;
  // Restore reads from the same-origin folder its listing resolved to; cleanup proofs never do.
  let readBase = base;
  /** `untyped` also admits direct backup files whose type the server withheld (restore only). */
  async function fileNames(untyped: boolean, signal?: AbortSignal) {
    let at = base;
    // Restore reads a saved alias the way v1.3.0 did: its same-origin redirect names the folder.
    const follow: Fetch = async (u, init) => {
      const res = await f(u, init);
      if (untyped && res.redirected && davPath(res.url, new URL(`${base}/`)))
        readBase = at = res.url.replace(/\/+$/, '');
      return res;
    };
    const resources =
      (await propfind(follow, base, auth, '1', 'WebDAV listing', undefined, signal)) ?? [];
    const folder = new URL(`${at}/`);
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
      const file =
        !duplicate &&
        !trailingSlash &&
        (r.file || (untyped && r.untyped && BACKUP_FILE.test(name)));
      if (duplicate || (!file && !r.collection)) incomplete = true;
      candidates.set(name, file);
    }
    // Cleanup never prunes from a listing known to be incomplete (a hidden copy may be newer).
    // A Depth 1 answer without the folder's own row is not known to be the whole folder.
    if ((incomplete || !folderSeen) && !untyped)
      throw new Error('WebDAV listing could not be read');
    // An incomplete listing can still provide verified backups for restore.
    if (
      (incomplete || (!folderSeen && candidates.size === 0)) &&
      ![...candidates].some(([name, file]) => file && BACKUP_FILE.test(name))
    ) {
      throw new Error('WebDAV listing could not be read');
    }
    // Cleanup also sees a backup name that is now a folder, so it can warn about it.
    return [...candidates].flatMap(([name, file]) =>
      file || (!untyped && BACKUP_FILE.test(name)) ? [name] : [],
    );
  }
  const put = (name: string, bytes: Uint8Array, signal?: AbortSignal) =>
    f(file(name), {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      body: bytes as BodyInit,
      signal,
    });
  const direct: Fetch = async (u, init) => {
    const res = await f(u, { ...init, redirect: 'manual' });
    if (isRedirect(res))
      throw new Error('WebDAV cleanup refused a redirect. Use the server’s direct folder address.');
    return res;
  };
  return {
    async put(name, bytes, signal) {
      let res = await put(name, bytes, signal);
      if (res.status === 404 || res.status === 409) {
        // The folder may not exist yet; create it (one level) and retry once.
        await f(base, { method: 'MKCOL', headers: auth, signal });
        res = await put(name, bytes, signal);
      }
      await ok(res, 'WebDAV upload');
    },
    list: (signal) => fileNames(false, signal),
    listRestorable: () => fileNames(true),
    async delete(name, signal, version) {
      if (!BACKUP_FILE.test(name)) return;
      const url = new URL(file(name));
      const props = '<resourcetype/><getetag/>';
      const resources = await propfind(
        direct,
        url.href,
        auth,
        '0',
        'WebDAV listing',
        props,
        signal,
      );
      if (!resources) return; // Already gone (404).
      // Exactly one unambiguous response, for exactly the requested resource.
      const [r] = resources;
      const match = r && exactHref(r.strictHref, url);
      if (resources.length !== 1 || !r?.unambiguous || !match)
        throw new Error('WebDAV listing could not be read');
      if (r.collection) throw new Error('a copy turned into a folder, so it was kept');
      if (!r.file || match === 'slash') throw new Error('WebDAV listing could not be read');
      // If-Match binds the DELETE to the bytes cleanup read: a resource replaced since then
      // (for example by a collection, which DELETE would remove recursively) fails with 412.
      // This holds only on servers that enforce If-Match; OxiCloud does not, so it never prunes.
      if (!STRONG_ETAG.test(r.etag))
        throw new Error('WebDAV delete skipped: the server gave no strong ETag for the backup');
      if (r.etag !== version)
        throw new Error('a copy changed after it was checked, so it was kept');
      await ok(
        await direct(url.href, {
          method: 'DELETE',
          headers: { ...auth, 'If-Match': version },
          signal,
        }),
        'WebDAV delete',
      );
    },
    async get(name, signal) {
      const res = await ok(
        await f(`${readBase}/${encodeURIComponent(name)}`, {
          method: 'GET',
          headers: auth,
          signal,
        }),
        'WebDAV download',
      );
      return readBody(res);
    },
    async read(name, signal, count) {
      const res = await ok(
        await direct(file(name), { method: 'GET', headers: auth, signal }),
        'WebDAV download',
      );
      return { version: strongEtag(res), bytes: await readBody(res, count) };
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
  // No delete, so no automatic retention: OxiCloud's DELETE ignores If-Match (v0.10.1), so a
  // conditional delete cannot be bound to the checked file. Old copies are removed by hand.
  const {
    delete: _unsafe,
    read: _read,
    ...target
  } = webdavTarget({ ...c, url }, async (u, init) => {
    layout ??= verifyLayout(init?.signal).catch((error) => {
      layout = undefined;
      throw error;
    });
    await layout;
    return send(u, init);
  });
  return target;
}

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
  // Documented Amazon S3 path-style endpoints in commercial regions, and no bucket name that is an
  // alias of another service (access point, Object Lambda, directory bucket, multi-region).
  const amazonS3 =
    /^https:\/\/s3(?:(?:\.dualstack)?\.(?:af|ap|ca|eu|il|me|mx|sa|us)-[a-z]+-\d{1,2})?\.amazonaws\.com\/*$/i.test(
      c.endpoint,
    ) &&
    /^[a-z\d][a-z\d.-]{1,61}[a-z\d]$/.test(c.bucket) &&
    !/(?:-s3alias|--[a-z]+-s3|\.mrap)$/.test(c.bucket);
  const objectUrl = (name: string) =>
    new URL(`${root}/${key(name).split('/').map(encodeURIComponent).join('/')}`);
  async function send(
    method: string,
    url: URL,
    signal?: AbortSignal,
    body?: Uint8Array,
    extra?: Record<string, string>,
    redirect?: RequestRedirect,
  ): Promise<Response> {
    const headers = await signRequest({
      headers: extra,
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
      headers: { ...extra, ...headers },
      body: body as BodyInit | undefined,
      signal,
      redirect,
    });
  }
  // shortcut: one page only (up to 1,000 keys); paginate when someone has more backups.
  async function page(signal?: AbortSignal) {
    const url = new URL(`${root}/`);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', prefix);
    return ok(await send('GET', url, signal), 'S3 listing');
  }
  const names = (keys: string[]) =>
    keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  return {
    async put(name, bytes, signal) {
      await ok(await send('PUT', objectUrl(name), signal, bytes), 'S3 upload');
    },
    async list(signal) {
      const bytes = await readBody(await page(signal));
      let keys: string[] | undefined;
      try {
        keys = s3ListedKeys(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {}
      // Cleanup never prunes from a partial listing (a hidden copy may be newer).
      if (!keys) throw new Error('the S3 listing was incomplete');
      return names(keys);
    },
    async listRestorable() {
      const text = await (await page()).text();
      return names([...text.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => unxml(m[1] ?? '')));
    },
    async delete(name, signal, version) {
      // Only Amazon S3 documents that DELETE honours If-Match; another provider may ignore it and
      // remove a copy replaced since it was checked.
      if (!amazonS3)
        throw new Error(
          'old copies were kept: this S3 provider is not known to enforce If-Match on delete; remove them by hand',
        );
      if (!STRONG_ETAG.test(version)) throw new Error('a copy had no revision, so it was kept');
      const res = await send(
        'DELETE',
        objectUrl(name),
        signal,
        undefined,
        { 'if-match': version },
        'manual',
      );
      if (isRedirect(res))
        throw new Error('S3 cleanup refused a redirect. Use the bucket’s own region endpoint.');
      await ok(res, 'S3 delete');
    },
    async read(name, signal, count) {
      const res = await ok(await send('GET', objectUrl(name), signal), 'S3 download');
      return {
        version: res.redirected ? undefined : strongEtag(res),
        bytes: await readBody(res, count),
      };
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
