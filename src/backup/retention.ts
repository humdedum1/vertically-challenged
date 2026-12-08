// Names only ever hold what backupName() writes; a listing can't smuggle in a path.
export const BACKUP_FILE = /^vc-backup-\d{8}-\d{6}(-[\p{L}\p{N}_-]+)?\.vcb$/u;

/** `attempt` (8 hex digits) keeps an interrupted upload off every other run's file name. */
export function backupName(now: Date, device: string, attempt = ''): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  let dev = device.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  // Cut by code point so no surrogate pair is split (an unpaired one breaks URL encoding).
  dev = [...dev].slice(0, 30).join('');
  // Keep the stable device id at the end when a long name is cut.
  const id = /-[a-z0-9]{10}$/.exec(device)?.[0];
  if (id && !dev.endsWith(id)) dev = [...dev].slice(0, 19).join('').replace(/-+$/, '') + id;
  return `vc-backup-${stamp}${attempt && `--${attempt}`}${dev ? `-${dev}` : ''}.vcb`;
}
