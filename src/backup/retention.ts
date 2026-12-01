// Names only ever hold what backupName() writes; a listing can't smuggle in a path.
export const BACKUP_FILE = /^vc-backup-\d{8}-\d{6}(-[\p{L}\p{N}_-]+)?\.vcb$/u;

// `--` then an attempt id; a device name never starts with a hyphen, so it can't look like one.
const ATTEMPT = /^--[0-9a-f]{8}(?=[-.])/;
const STAMP = 'vc-backup-00000000-000000'.length;

/** `attempt` (8 hex digits) keeps an interrupted upload off every other run's file name. */
export function backupName(now: Date, device: string, attempt = ''): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  let dev = device.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  // Cut by code point so no surrogate pair is split (an unpaired one breaks URL encoding).
  dev = [...dev].slice(0, 30).join('');
  // Keep the stable id at the end when a long name is cut: cleanup finds this device's files by it.
  const id = /-[a-z0-9]{10}$/.exec(device)?.[0];
  if (id && !dev.endsWith(id)) dev = [...dev].slice(0, 19).join('').replace(/-+$/, '') + id;
  return `vc-backup-${stamp}${attempt && `--${attempt}`}${dev ? `-${dev}` : ''}.vcb`;
}

/**
 * The stable device id a name ends in, if it is reliable: v1.3.0 and older (no attempt id) cut the
 * label to 30 units, which can lose the id or leave the end of a name that looks like one.
 */
export function deviceIdOf(name: string): string | undefined {
  const cut = !ATTEMPT.test(name.slice(STAMP)) && name.length >= STAMP + 1 + 30 + '.vcb'.length;
  if (cut) return;
  return /-([a-z0-9]{10})\.vcb$/.exec(labelOf(name) ?? '')?.[1];
}

/** The device label part of a name (after the time and attempt id), e.g. `-laptop-ab12345678.vcb`. */
export function labelOf(name: string): string | undefined {
  if (BACKUP_FILE.test(name)) return name.slice(STAMP).replace(ATTEMPT, '');
}

/**
 * The old name-only retention policy, kept as a test reference for the name grammar. Cleanup no
 * longer uses it: the scheduler deletes only copies it has just downloaded and decoded.
 */
export function selectToDelete(names: readonly string[], keep: number): string[] {
  const byDevice = new Map<string, string[]>();
  for (const n of names) {
    if (!BACKUP_FILE.test(n)) continue;
    const suffix = n.slice(STAMP).replace(ATTEMPT, '');
    // Newer names end in the stable device id, so a renamed device still prunes its old copies.
    const device = /-([a-z0-9]{10})\.vcb$/.exec(suffix)?.[1] ?? suffix;
    byDevice.set(device, [...(byDevice.get(device) ?? []), n]);
  }
  return [...byDevice.values()].flatMap((list) => list.sort().reverse().slice(Math.max(1, keep)));
}
