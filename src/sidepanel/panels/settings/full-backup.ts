import { browser } from 'wxt/browser';
import {
  type BackupConfig,
  originPattern,
  requiredAccess,
} from '../../../background/backup/scheduler';
import {
  BackupError,
  BackupPassphraseRequired,
  decode,
  encode,
  MAX_BACKUP_BYTES,
} from '../../../backup/codec';
import { makeTarget } from '../../../backup/make-target';
import { BACKUP_FILE } from '../../../backup/retention';
import { buildFullBackup, parseFullBackup, type RestoredFull } from '../../../backup/snapshot';
import type { BackupTarget } from '../../../backup/targets';
import type { Settings } from '../../../settings/schema';
import { FIREFOX } from '../../../shared/browser-urls';
import type { WindowLayout } from '../../../shared/layout';
import { SESSIONS_KEY } from '../../../shared/sessions';
import type { Theme } from '../../../themes/palette';
import { isCustomId } from '../../theme-registry.svelte';

const CSS_KEY = 'customCss';

/** Reads everything, builds the snapshot and encodes it (encrypted when a passphrase is given). */
export async function createFullBackup(
  settings: Settings,
  themes: readonly Theme[],
  passphrase: string,
): Promise<{ bytes: Uint8Array; sessions: number; layouts: number }> {
  const res: { ok: boolean; layouts: WindowLayout[]; error?: string } =
    await browser.runtime.sendMessage({ type: 'backupLayouts' });
  if (!res?.ok) throw new Error(res?.error ?? 'Couldn’t read pinned layouts');
  const local = await browser.storage.local.get([SESSIONS_KEY, CSS_KEY]);
  const full = buildFullBackup(
    {
      settings,
      themes,
      layouts: res.layouts,
      sessions: local[SESSIONS_KEY],
      customCss: local[CSS_KEY],
    },
    browser.runtime.getManifest().version,
  );
  return {
    bytes: await encode(full, passphrase),
    sessions: full.sessions.length,
    layouts: full.backup.layouts.length,
  };
}

export type Opened =
  | { ok: true; value: RestoredFull; warnings: string[] }
  | { ok: false; error: string; needsPassphrase?: boolean };

/** Decodes and validates backup bytes; nothing is written. */
export async function openFullBackupBytes(bytes: Uint8Array, passphrase: string): Promise<Opened> {
  if (bytes.length > MAX_BACKUP_BYTES)
    return { ok: false, error: 'File is too large to be a backup' };
  try {
    const r = parseFullBackup(await decode(bytes, passphrase), isCustomId);
    return r.ok ? { ok: true, value: r.value, warnings: r.warnings } : r;
  } catch (err) {
    if (!(err instanceof BackupError)) throw err;
    return {
      ok: false,
      error: err.message,
      needsPassphrase: err instanceof BackupPassphraseRequired,
    };
  }
}

export async function openFullBackup(file: File, passphrase: string): Promise<Opened> {
  if (file.size > MAX_BACKUP_BYTES) return { ok: false, error: 'File is too large to be a backup' };
  return openFullBackupBytes(new Uint8Array(await file.arrayBuffer()), passphrase);
}

/** Call from a click with the saved config: synchronous up to the access request. */
async function remoteTarget(cfg: BackupConfig, unchanged: () => boolean) {
  const t = makeTarget(cfg, () => ({ put: async () => {} }));
  if (cfg.target === 'downloads' || !t.list || !t.get)
    throw new Error('Choose and save a server under Automatic backups first');
  // Reading a WebDAV folder may need no login; saving and uploading still require one.
  const origin = cfg.target === 'webdav' && originPattern(cfg.webdav.url);
  const access = origin ? { origins: [origin] } : requiredAccess(cfg);
  // The framed Firefox popup has no permissions API; each request still checks or needs the grant.
  const permissions = browser.permissions;
  let recheckGrant: boolean | undefined;
  if (permissions) {
    recheckGrant = await (async () => permissions.request(access as never))().catch(() => {
      if (cfg.target === 'oxicloud') return false;
      // Firefox cannot represent a WebDAV origin that uses a nonstandard port.
      if (origin && !(FIREFOX && new URL(origin).port)) return true;
    });
    if (recheckGrant === false) throw new Error('Permission was not granted, so nothing was read');
  }
  const check = async () => {
    if (!unchanged()) throw new Error('The backup settings changed; list the backups again');
    if (recheckGrant && !(await permissions.contains(access as never).catch(() => false)))
      throw new Error('Permission was revoked; grant access and try again');
    if (!unchanged()) throw new Error('The backup settings changed; list the backups again');
  };
  await check();
  return { t: t as BackupTarget & Required<Pick<BackupTarget, 'list' | 'get'>>, check };
}

/** The target behind the shown listing: opening reads from the folder that listing resolved. */
let listed: { cfg: BackupConfig; t: BackupTarget } | undefined;

/** Backup file names on the configured server, newest first. `unchanged`: is `cfg` still saved? */
/** `warn` hears why the names may be incomplete. */
export async function listRemoteBackups(
  cfg: BackupConfig,
  unchanged = () => true,
  warn?: (message: string) => void,
): Promise<string[]> {
  const { t, check } = await remoteTarget(cfg, unchanged);
  const notes: string[] = [];
  const names = await t.list((message) => notes.push(message));
  await check();
  listed = { cfg, t };
  for (const message of notes) warn?.(message);
  // The picker keys its rows by name, so a name a server lists twice must appear once.
  return [...new Set(names)]
    .filter((n) => BACKUP_FILE.test(n))
    .sort()
    .reverse();
}

export async function openRemoteBackup(
  cfg: BackupConfig,
  name: string,
  passphrase: string,
  unchanged = () => true,
): Promise<Opened> {
  if (!BACKUP_FILE.test(name)) return { ok: false, error: 'Not a backup file name' };
  const { t: fresh, check } = await remoteTarget(cfg, unchanged);
  // Same saved config object as the listing (a changed config is a new object): reuse its target
  // for the folder a WebDAV listing resolved. Others get a fresh one: a Dropbox token may have
  // expired, and OxiCloud must check its drive layout again before reading.
  const t = listed?.cfg === cfg && cfg.target === 'webdav' ? (listed.t as typeof fresh) : fresh;
  const open = (bytes: Uint8Array) => openFullBackupBytes(bytes, passphrase);
  const result = t.open ? await t.open(name, open, check) : await open(await t.get(name));
  await check();
  return result;
}

/** Additive parts only; settings and themes are applied by the caller (they own that state). */
/** Returns how many sessions were actually added (the rest already existed or exceeded the cap). */
export async function restoreFullExtras(r: RestoredFull): Promise<number> {
  if (r.layouts.length) {
    const res: { ok: boolean; error?: string } = await browser.runtime.sendMessage({
      type: 'restoreBackupLayouts',
      layouts: r.layouts,
    });
    if (!res?.ok) throw new Error(res?.error ?? 'Couldn’t restore pinned layouts');
  }
  let added = 0;
  if (r.sessions.length) {
    const res: { ok: boolean; count?: number; error?: string } = await browser.runtime.sendMessage({
      type: 'restoreSessions',
      sessions: r.sessions,
    });
    if (!res?.ok) throw new Error(res?.error ?? 'Couldn’t restore sessions');
    added = res.count ?? 0;
  }
  if (r.customCss) await browser.storage.local.set({ [CSS_KEY]: r.customCss });
  return added;
}
