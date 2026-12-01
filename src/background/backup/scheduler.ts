import { decode, encode, MAX_BACKUP_BYTES } from '../../backup/codec';
import type { DropboxConfig } from '../../backup/dropbox';
import { BACKUP_FILE, backupName, deviceIdOf } from '../../backup/retention';
import { buildFullBackup, type FullParts, parseFullBackup } from '../../backup/snapshot';
import {
  type BackupTarget,
  type OxiCloudConfig,
  oxicloudOrigin,
  oxicloudUrl,
  type S3Config,
  type WebDavConfig,
} from '../../backup/targets';
import { FIREFOX } from '../../shared/browser-urls';
import { createWriteQueue } from '../write-queue';

export type { BackupTarget };

export const CONFIG_KEY = 'vc:backup:config';
export const STATUS_KEY = 'vc:backup:status';
export const BACKUP_ALARM = 'vc-auto-backup';
const BACKUP_CONFIG_VERSION = 1;
const STATUS_VERSION = 1;
/** In storage.session: memory only, so it ends with the browser session and no copied profile has it. */
export const UPLOADS_KEY = 'vc:backup:uploads';
export const RETENTION_ERROR_PREFIX = 'Retention failed: ';

export type Interval = 'off' | 'daily' | 'weekly';
export type TargetKind = 'downloads' | 'webdav' | 'oxicloud' | 's3' | 'dropbox';
/**
 * Per machine, in storage.local: never synced and never part of a backup. Server credentials
 * live here in plain form (the extension needs them unattended); use an app password or a
 * bucket-scoped key.
 */
export interface BackupConfig {
  version: typeof BACKUP_CONFIG_VERSION;
  interval: Interval;
  target: TargetKind;
  webdav: WebDavConfig;
  oxicloud: OxiCloudConfig;
  s3: S3Config;
  dropbox: DropboxConfig;
  /** Empty = unencrypted. Stored locally so unattended runs can encrypt; see the design spec. */
  passphrase: string;
  keep: number;
}
export interface BackupStatus {
  version?: typeof STATUS_VERSION;
  at?: number;
  name?: string;
  hash?: string;
  error?: string;
  skipped?: boolean;
  /** Last successful backup or unchanged-content check. */
  checkedAt?: number;
  /** Where the last good backup went (see targetKey), so a new target gets its first copy. */
  to?: string;
  /** The backup at `name` is confirmed, but cleanup after it has not finished. */
  cleanup?: 'pending';
}
/** One upload this browser session sent: the only evidence that lets cleanup delete a copy. */
export interface Upload {
  name: string;
  /** The exact destination and login (see destinationId). */
  to: string;
  /** SHA-256 of the bytes sent. */
  sha256: string;
}
export interface StorageLike {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
export interface SchedulerDeps {
  storage: StorageLike;
  /** storage.session. Without it nothing is ever deleted. */
  session?: StorageLike;
  collect(): Promise<FullParts>;
  target(cfg: BackupConfig): BackupTarget;
  version: string;
  device: () => Promise<string>;
  now?: () => Date;
}

export const DEFAULT_CONFIG: BackupConfig = {
  version: BACKUP_CONFIG_VERSION,
  interval: 'off',
  target: 'downloads',
  webdav: { url: '', user: '', password: '' },
  oxicloud: { server: '', user: '', password: '', folder: 'Vertically Challenged Backups' },
  s3: { endpoint: '', region: 'us-east-1', bucket: '', prefix: '', accessKey: '', secretKey: '' },
  dropbox: { appKey: '', refreshToken: '' },
  passphrase: '',
  keep: 7,
};

const text = (v: unknown, max = 500): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';
/**
 * http:// is only acceptable on a network you control: loopback, private ranges, .local names
 * and single-label intranet hosts. Anything on the public internet must use https://.
 */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1')
    return true;
  if (/^fe80:|^f[cd][0-9a-f]{2}:/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  return !h.includes('.') && !h.includes(':');
}

/** Only https:// URLs, or http:// on a private network, are ever fetched. */
const url = (v: unknown): string => {
  const t = text(v, 2000);
  try {
    const u = new URL(t);
    if (u.protocol === 'https:') return t;
    return u.protocol === 'http:' && isPrivateHost(u.hostname) ? t : '';
  } catch {
    return '';
  }
};
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};

/** Host pattern to request at runtime for a server URL; null when it isn't a valid URL. */
export function originPattern(raw: string): string | null {
  const u = url(raw);
  return u ? `${new URL(u).protocol}//${new URL(u).host}/*` : null;
}

/** A Nextcloud web-UI link (/apps/files/…?dir=/X) isn't WebDAV; rewrite it to the DAV folder. */
export function davUrl(raw: string, user: string): string {
  try {
    const u = new URL(raw);
    if (!user || !u.pathname.includes('/apps/files')) return raw;
    const dir = (u.searchParams.get('dir') ?? '/').split('/').filter(Boolean);
    const root = u.pathname.slice(0, u.pathname.indexOf('/apps/files'));
    return `${u.origin}${root}/remote.php/dav/files/${encodeURIComponent(user)}/${dir.map(encodeURIComponent).join('/')}`.replace(
      /\/$/,
      '',
    );
  } catch {
    return raw;
  }
}

export function parseConfig(raw: unknown): BackupConfig {
  // Unversioned configs use the same flat fields as v1. Only an explicit save writes v1.
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const interval: Interval = r.interval === 'daily' || r.interval === 'weekly' ? r.interval : 'off';
  const keep = typeof r.keep === 'number' && r.keep >= 1 && r.keep <= 100 ? Math.floor(r.keep) : 7;
  const w = obj(r.webdav);
  const o = obj(r.oxicloud);
  const server = url(o.server);
  const c = obj(r.s3);
  const d = DEFAULT_CONFIG.s3;
  return {
    version: BACKUP_CONFIG_VERSION,
    interval,
    keep,
    target:
      r.target === 'webdav' ||
      r.target === 'oxicloud' ||
      r.target === 's3' ||
      r.target === 'dropbox'
        ? r.target
        : 'downloads',
    webdav: {
      url: davUrl(url(w.url), text(w.user)),
      user: text(w.user),
      // Trimmed: a pasted app password with a stray space/newline gets a 401.
      password: typeof w.password === 'string' ? w.password.trim() : '',
    },
    oxicloud: {
      // A pasted /files/… web link isn't WebDAV; only its server is wanted.
      server: oxicloudOrigin(server) ?? '',
      user: text(o.user),
      password: typeof o.password === 'string' ? o.password.trim() : '',
      folder: text(o.folder) || DEFAULT_CONFIG.oxicloud.folder,
    },
    s3: {
      endpoint: url(c.endpoint),
      region: text(c.region, 60) || d.region,
      bucket: text(c.bucket, 100),
      prefix: text(c.prefix, 200),
      accessKey: text(c.accessKey),
      secretKey: typeof c.secretKey === 'string' ? c.secretKey : '',
    },
    dropbox: {
      appKey: text(obj(r.dropbox).appKey, 100),
      refreshToken: text(obj(r.dropbox).refreshToken, 500),
    },
    passphrase: typeof r.passphrase === 'string' ? r.passphrase : '',
  };
}

/** Identifies a destination (and whether it gets encrypted copies) without secrets. */
export function targetKey(c: BackupConfig): string {
  const where =
    c.target === 'webdav'
      ? `webdav:${c.webdav.url}`
      : c.target === 'oxicloud'
        ? `oxicloud:${c.oxicloud.user}@${c.oxicloud.server}/${c.oxicloud.folder}`
        : c.target === 's3'
          ? `s3:${c.s3.endpoint}/${c.s3.bucket}/${c.s3.prefix}`
          : c.target === 'dropbox'
            ? `dropbox:${c.dropbox.appKey}`
            : 'downloads';
  return `${c.passphrase ? 'enc:' : ''}${where}`;
}

/** Identifies the destination and its login. Any changed setting or credential is another one. */
export const destinationId = (c: BackupConfig): Promise<string> =>
  sha256(JSON.stringify([c.target, c.target === 'downloads' ? null : c[c.target]]));

/**
 * The stored status as v1. A record from before versions keeps its last-success fields; nothing in
 * it lets cleanup delete a copy (an `own` list is dropped, and those copies stay with a warning).
 * A record of another version never suppresses a backup or a cleanup.
 */
export function parseStatus(raw: unknown): BackupStatus {
  const r = obj(raw);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const known = r.version === undefined || r.version === STATUS_VERSION;
  const out: BackupStatus = {
    version: STATUS_VERSION,
    at: num(r.at),
    name: str(r.name),
    hash: str(r.hash),
    error: str(r.error),
    skipped: typeof r.skipped === 'boolean' ? r.skipped : undefined,
    checkedAt: num(r.checkedAt),
    to: str(r.to),
    cleanup: !known || r.cleanup !== undefined ? 'pending' : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as BackupStatus;
}

async function readUploads(session: StorageLike): Promise<Upload[]> {
  const raw = (await session.get(UPLOADS_KEY))[UPLOADS_KEY];
  return (Array.isArray(raw) ? raw.map(obj) : []).flatMap(({ name, to, sha256 }) =>
    typeof name === 'string' && typeof to === 'string' && typeof sha256 === 'string'
      ? [{ name, to, sha256 }]
      : [],
  );
}

/**
 * Records an upload about to start; returns what this session sent there, as name to SHA-256.
 * Evidence for any other destination is dropped, so copies there stay, with a warning.
 */
async function recordUpload(session: StorageLike | undefined, up: Upload) {
  try {
    if (!session) return new Map<string, string>();
    const known = (await readUploads(session)).filter((u) => u.to === up.to && u.name !== up.name);
    // shortcut: capped at the newest 500; an older upload's copy then stays, with a warning.
    const all = [...known, up].slice(-500);
    await session.set({ [UPLOADS_KEY]: all });
    return new Map(all.map((u) => [u.name, u.sha256]));
  } catch {
    return new Map<string, string>(); // No evidence, so nothing is deleted; the backup still runs.
  }
}

/** What the browser must grant before this config can back up; throws on incomplete input. */
export function requiredAccess(
  c: BackupConfig,
  originOf: (url: string) => string | null = originPattern,
  dropboxOrigins: string[] = ['https://api.dropboxapi.com/*', 'https://content.dropboxapi.com/*'],
): { permissions?: string[]; origins?: string[] } {
  if (c.target === 'downloads') return { permissions: ['downloads'] };
  if (c.target === 'dropbox') {
    if (!c.dropbox.refreshToken) throw new Error('Connect Dropbox first');
    return { origins: dropboxOrigins };
  }
  const address = {
    webdav: c.webdav.url,
    oxicloud: c.oxicloud.server,
    s3: c.s3.endpoint,
  }[c.target];
  const origin = originOf(address);
  if (!origin)
    throw new Error('Enter a valid https:// address (http:// works only on your own network)');
  if (c.target === 'webdav' && !(c.webdav.user && c.webdav.password))
    throw new Error('Enter the WebDAV user and password');
  if (c.target === 'oxicloud') {
    const destination = oxicloudUrl({
      ...c.oxicloud,
      folder: c.oxicloud.folder.trim() || DEFAULT_CONFIG.oxicloud.folder,
    });
    if (FIREFOX && new URL(destination).port)
      throw new Error('Firefox requires a standard port for OxiCloud: HTTP 80 or HTTPS 443');
    if (!(c.oxicloud.user && c.oxicloud.password))
      throw new Error('Enter your OxiCloud username and app password');
  }
  if (c.target === 's3' && !(c.s3.bucket && c.s3.accessKey && c.s3.secretKey))
    throw new Error('Enter the bucket, access key and secret key');
  return { origins: [origin] };
}

/**
 * The config a save writes and the grant to request first. Turning a schedule off needs no grant,
 * so it still works after access was revoked. Throws on incomplete input.
 */
export function prepareSave(next: BackupConfig, passphrase: string, manual: boolean) {
  const config = parseConfig({ ...next, passphrase });
  return {
    config,
    access: manual || config.interval !== 'off' ? requiredAccess(config) : undefined,
  };
}

export type Health = 'off' | 'ok' | 'failed' | 'stale';

/** Whether the schedule is working: the last run failed, or none succeeded in 2.5 intervals. */
export function backupHealth(cfg: BackupConfig, status: BackupStatus, nowMs: number): Health {
  const minutes = intervalMinutes(cfg.interval);
  if (minutes === 0) return 'off';
  if (status.error) return 'failed';
  // An upload and a cleanup can each take the phase limit; pending past both was interrupted.
  if (status.cleanup && nowMs - (status.at ?? 0) > 2 * PHASE_LIMIT_MS) return 'failed';
  const last = status.checkedAt ?? status.at;
  // Never ran yet (just switched on): give the first alarm a full period before warning.
  if (last === undefined) return 'ok';
  return nowMs - last > minutes * 60_000 * 2.5 ? 'stale' : 'ok';
}

export const intervalMinutes = (i: Interval): number =>
  i === 'daily' ? 1440 : i === 'weekly' ? 10080 : 0;

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Bytes(b: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', b as BufferSource);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** How long one upload or cleanup may hold up later runs. A stalled request must not block them. */
const PHASE_LIMIT_MS = 10 * 60_000;

/** Automatic cleanup's read budget: copies beyond `keep` and total bytes. Manual restore has none. */
const CLEANUP_EXTRA_READS = 5;
const CLEANUP_MAX_BYTES = 200 * 1024 * 1024;

/** Fails `task` after the limit. An expired task must check `signal` before every further request. */
async function withinLimit<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('The server did not finish in time');
      reject(err);
      stop.abort(err);
    }, PHASE_LIMIT_MS);
  });
  try {
    return await Promise.race([task(stop.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Per storage area: the run queue, and the seconds this worker already used there. */
const lanes = new WeakMap<
  StorageLike,
  { queue: ReturnType<typeof createWriteQueue>; used: Set<string> }
>();

/**
 * Runs one backup. `force` ignores the unchanged-content skip (Back up now). Scheduled and forced
 * runs take turns, so the status always describes the bytes at its recorded name.
 */
export function runBackup(deps: SchedulerDeps, force = false): Promise<BackupStatus> {
  let lane = lanes.get(deps.storage);
  if (!lane) {
    lane = { queue: createWriteQueue(), used: new Set() };
    lanes.set(deps.storage, lane);
  }
  const { queue, used } = lane;
  return queue(() => runOne(deps, force, used));
}

async function runOne(
  deps: SchedulerDeps,
  force: boolean,
  used: Set<string>,
): Promise<BackupStatus> {
  const now = (deps.now ?? (() => new Date()))();
  const stored = await deps.storage.get(STATUS_KEY);
  const prev = parseStatus(stored[STATUS_KEY]);
  let status: BackupStatus;
  try {
    const cfg = parseConfig((await deps.storage.get(CONFIG_KEY))[CONFIG_KEY]);
    // An alarm queued before the schedule was switched off must not run (Back up now still does).
    if (!force && cfg.interval === 'off') return prev;
    if (FIREFOX && cfg.target === 'oxicloud') requiredAccess(cfg);
    const parts = await deps.collect();
    // Hash with a fixed clock so only real content changes count as a change.
    const hash = await sha256(JSON.stringify(buildFullBackup(parts, deps.version, new Date(0))));
    const to = targetKey(cfg);
    const needsRetry =
      prev.cleanup || (prev.error && !prev.error.startsWith(RETENTION_ERROR_PREFIX));
    if (!force && hash === prev.hash && prev.to === to && !needsRetry) {
      status = { ...prev, skipped: true, checkedAt: now.getTime() };
    } else {
      const bytes = await encode(buildFullBackup(parts, deps.version, now), cfg.passphrase);
      const target = deps.target(cfg);
      const device = await deps.device();
      // A second run in the same second takes the next free one, so names sort in run order.
      let at = now.getTime();
      const second = () => backupName(new Date(at), '').replace('.vcb', '');
      while (prev.name?.startsWith(second()) || used.has(second())) at += 1000;
      used.add(second());
      // The second alone is not unique: a dead worker's upload may still land in it.
      const name = backupName(new Date(at), device, crypto.randomUUID().slice(0, 8));
      // Recorded before the upload: a copy that lands although this run then fails is still ours.
      const mine = await recordUpload(deps.session, {
        name,
        to: await destinationId(cfg),
        sha256: await sha256Bytes(bytes),
      });
      await withinLimit(async (signal) => {
        await target.put(name, bytes, signal);
        signal.throwIfAborted();
        // Read it back: a server that accepted the upload but stored something else is caught now,
        // not on the day the backup is needed.
        if (
          target.get &&
          (await sha256Bytes(await target.get(name, signal))) !== (await sha256Bytes(bytes))
        )
          throw new Error('The uploaded backup did not match what was sent; check the server');
      });
      const { read, list } = target;
      status = {
        version: STATUS_VERSION,
        at: now.getTime(),
        checkedAt: now.getTime(),
        name,
        hash,
        to,
      };
      // Recorded before cleanup, which can stall or be interrupted: then the next run repeats it.
      await deps.storage.set({
        [STATUS_KEY]:
          read && list && target.delete ? { ...status, cleanup: 'pending' as const } : status,
      });
      try {
        await withinLimit(async (signal) => {
          if (!read || !list || !target.delete) return;
          // Names, ids and stored records prove nothing (a copied profile has them all): only
          // copies this browser session uploaded here may go, while they hold the bytes it sent.
          const id = /-([a-z0-9]{10})$/.exec(device)?.[1];
          let spent = 0;
          const count = (bytes: number) => {
            spent += bytes;
          };
          // When the decoded copy was made, or undefined if it does not fully decode with the current
          // passphrase or is not what was sent (partial, replaced): such copies never count or go.
          const created = async (n: string) => {
            try {
              const { bytes, version } = await read(n, signal, count);
              if ((await sha256Bytes(bytes)) !== mine.get(n)) return undefined;
              const raw = await decode(bytes, cfg.passphrase);
              const at = Date.parse((raw as { createdAt?: string }).createdAt ?? '');
              return parseFullBackup(raw, () => true).ok && !Number.isNaN(at)
                ? { at, version }
                : undefined;
            } catch {
              signal.throwIfAborted();
              return undefined;
            }
          };
          const keep = Math.max(1, cfg.keep);
          // Every recorded name is read; only copies just decoded are ever deleted.
          const verified: { n: string; at: number; version?: string }[] = [];
          const notes: string[] = [];
          let refusal = '';
          let unread = 0;
          let unsure = 0;
          let reads = 0;
          for (const n of new Set(await list(signal))) {
            if (!mine.has(n)) {
              const owner = deviceIdOf(n);
              if (n !== name && BACKUP_FILE.test(n) && (!owner || owner === id)) unsure++;
              continue;
            }
            // Automatic cleanup has its own budget, and a read starts only if a whole backup still
            // fits it; past it nothing is removed this run.
            if (
              ++reads > keep + CLEANUP_EXTRA_READS ||
              spent + MAX_BACKUP_BYTES > CLEANUP_MAX_BYTES
            ) {
              refusal = 'too many or too large copies to check, so none were removed';
              continue;
            }
            const got = await created(n);
            if (got === undefined) unread++;
            else verified.push({ n, ...got });
          }
          if (spent > CLEANUP_MAX_BYTES)
            refusal = 'too many or too large copies to check, so none were removed';
          // Newest first by when each copy was made, not by its name.
          verified.sort((x, y) => y.at - x.at || (x.n < y.n ? 1 : -1));
          if (!refusal && verified.length < keep && unread)
            refusal = `only ${verified.length} of ${keep} copies could be read back, so none were removed`;
          if (!refusal && verified.some((v) => v.at > now.getTime()))
            refusal = 'a copy is dated after this run (clock moved back?), so none were removed';
          let kept = 0;
          for (const { n, version } of refusal ? [] : verified.slice(keep)) {
            signal.throwIfAborted();
            if (n === name) continue;
            if (!version) {
              kept++;
              continue;
            }
            try {
              await target.delete(n, signal, version);
            } catch (err) {
              signal.throwIfAborted();
              refusal = err instanceof Error ? err.message : 'Unknown error';
              break;
            }
          }
          if (refusal) notes.push(refusal);
          if (kept)
            notes.push(`${kept} old copies were kept: the server gave no revision to check`);
          if (unread && !refusal.startsWith('only '))
            notes.push(
              `${unread} copies could not be read back as uploaded with the current passphrase and were kept`,
            );
          if (unsure)
            notes.push(
              `${unsure} copies that may be this device's but were not uploaded by this profile since the browser started were kept; remove them by hand when you no longer need them`,
            );
          if (notes.length) throw new Error(notes.join('; '));
        });
      } catch (err) {
        status = {
          ...status,
          error: RETENTION_ERROR_PREFIX + (err instanceof Error ? err.message : 'Unknown error'),
        };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Backup failed';
    status = {
      ...prev,
      // The retention prefix marks a kept upload (no retry), so other failures never start with it.
      error: message.startsWith(RETENTION_ERROR_PREFIX) ? `Backup failed: ${message}` : message,
      skipped: false,
    };
  }
  await deps.storage.set({ [STATUS_KEY]: status });
  return status;
}
