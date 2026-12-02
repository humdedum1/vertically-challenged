import { encode } from '../../backup/codec';
import type { DropboxConfig } from '../../backup/dropbox';
import { backupName } from '../../backup/retention';
import { buildFullBackup, type FullParts } from '../../backup/snapshot';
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
/** Earlier builds' cleanup warning: the backup itself was saved. */
const RETENTION_ERROR_PREFIX = 'Retention failed: ';
/** Dev's raw cleanup errors: only its pruning listed or deleted, after the upload was verified. */
const DEV_CLEANUP_ERROR =
  /^(?:(?:WebDAV|S3) (?:listing|delete)|Dropbox request) failed \(HTTP \d+\)$/;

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
  /** Unused: nothing is deleted automatically. Kept so stored configs load and save unchanged. */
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
}
export interface StorageLike {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
export interface SchedulerDeps {
  storage: StorageLike;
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

/**
 * The stored status as v1. A record from before versions keeps its last-success fields. Fields of
 * earlier builds' cleanup (`own`, `cleanup`, a retention warning, dev's raw cleanup error) are
 * dropped: nothing is deleted now, and the backup they followed was saved. A pending cleanup or a
 * dev cleanup error also drops the hash, so the next run makes and checks a copy. A record of
 * another version never suppresses a backup.
 */
export function parseStatus(raw: unknown): BackupStatus {
  const r = obj(raw);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const known = r.version === undefined || r.version === STATUS_VERSION;
  const error = str(r.error);
  const devCleanup = r.version === undefined && !!error && DEV_CLEANUP_ERROR.test(error);
  const out: BackupStatus = {
    version: STATUS_VERSION,
    at: num(r.at),
    name: str(r.name),
    // An interrupted cleanup or a dev cleanup error: the next run uploads and verifies a fresh copy.
    hash: known && r.cleanup === undefined && !devCleanup ? str(r.hash) : undefined,
    error: error?.startsWith(RETENTION_ERROR_PREFIX) || devCleanup ? undefined : error,
    skipped: typeof r.skipped === 'boolean' ? r.skipped : undefined,
    checkedAt: num(r.checkedAt),
    to: str(r.to),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as BackupStatus;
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

/** How long one upload may hold up later runs. A stalled request must not block them. */
const PHASE_LIMIT_MS = 10 * 60_000;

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
export function runBackup(
  deps: SchedulerDeps,
  force = false,
  clicked?: BackupConfig,
): Promise<BackupStatus> {
  let lane = lanes.get(deps.storage);
  if (!lane) {
    lane = { queue: createWriteQueue(), used: new Set() };
    lanes.set(deps.storage, lane);
  }
  const { queue, used } = lane;
  const manual = force
    ? clicked
      ? Promise.resolve(clicked)
      : loadConfig(deps.storage)
    : undefined;
  // A storage error belongs to this run even if it arrives while another run holds the queue.
  void manual?.catch(() => {});
  return queue(() => runOne(deps, used, manual));
}

async function loadConfig(storage: StorageLike): Promise<BackupConfig> {
  return parseConfig((await storage.get(CONFIG_KEY))[CONFIG_KEY]);
}

async function runOne(
  deps: SchedulerDeps,
  used: Set<string>,
  manual?: Promise<BackupConfig>,
): Promise<BackupStatus> {
  const now = (deps.now ?? (() => new Date()))();
  const stored = await deps.storage.get(STATUS_KEY);
  const prev = parseStatus(stored[STATUS_KEY]);
  let status: BackupStatus;
  try {
    const cfg = await (manual ?? loadConfig(deps.storage));
    // An alarm queued before the schedule was switched off must not run (Back up now still does).
    if (!manual && cfg.interval === 'off') return prev;
    if (FIREFOX && cfg.target === 'oxicloud') requiredAccess(cfg);
    const parts = await deps.collect();
    // Hash with a fixed clock so only real content changes count as a change.
    const hash = await sha256(JSON.stringify(buildFullBackup(parts, deps.version, new Date(0))));
    const to = targetKey(cfg);
    if (!manual && hash === prev.hash && prev.to === to && !prev.error) {
      status = { ...prev, skipped: true, checkedAt: now.getTime() };
    } else {
      const bytes = await encode(buildFullBackup(parts, deps.version, now), cfg.passphrase);
      const target = deps.target(cfg);
      // A second run in the same second takes the next free one, so names sort in run order.
      let at = now.getTime();
      const second = () => backupName(new Date(at), '').replace('.vcb', '');
      while (prev.name?.startsWith(second()) || used.has(second())) at += 1000;
      used.add(second());
      // The second alone is not unique: a dead worker's upload may still land in it.
      const name = backupName(new Date(at), await deps.device(), crypto.randomUUID().slice(0, 8));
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
      // Every copy stays on the server: nothing here ever deletes one.
      status = {
        version: STATUS_VERSION,
        at: now.getTime(),
        checkedAt: now.getTime(),
        name,
        hash,
        to,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Backup failed';
    status = {
      ...prev,
      // parseStatus drops errors with the old retention prefix, so a real failure never starts with it.
      error: message.startsWith(RETENTION_ERROR_PREFIX) ? `Backup failed: ${message}` : message,
      skipped: false,
    };
  }
  await deps.storage.set({ [STATUS_KEY]: status });
  return status;
}
