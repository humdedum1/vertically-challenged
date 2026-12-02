/**
 * Backup file codec: JSON → gzip → optional AES-GCM. Plain files start with the gzip magic
 * (1f 8b); encrypted ones with "VCBE". Zero dependencies (CompressionStream + WebCrypto).
 */
const MAGIC = new TextEncoder().encode('VCBE');
const PBKDF2_ITERATIONS = 600_000;
const SALT = 16;
const IV = 12;
const TAG = 16;
const MIN_GZIP_BYTES = 20;
/** Largest accepted file and decompressed size; a hostile file can't exhaust memory. */
export const MAX_BACKUP_BYTES = 50_000_000;
export const MAX_BACKUP_JSON = 200_000_000;
/** Header: magic, 4-byte iteration count, salt, iv. */
const HEADER = MAGIC.length + 4 + SALT + IV;

export class BackupError extends Error {}
export class BackupPassphraseRequired extends BackupError {}

/** A response body, refused as soon as it passes the backup size limit (a server can't fill memory). */
export async function readBody(
  res: Response,
  limit = MAX_BACKUP_BYTES,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (signal?.aborted) {
    void res.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  const declared = Number(res.headers.get('content-length'));
  const tooLarge = () =>
    new BackupError(
      limit === MAX_BACKUP_BYTES
        ? 'File is too large to be a backup'
        : 'Server response is too large',
    );
  if (declared > limit) {
    void res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.length;
      if (size > limit) {
        cancel();
        throw tooLarge();
      }
      parts.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
  signal?.throwIfAborted();
  return bytes;
}

async function pipe(bytes: Uint8Array, t: CompressionStream | DecompressionStream, cap: number) {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(t).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > cap) {
        // Preserve the size error if cancelling the stream also fails.
        await reader.cancel().catch(() => {});
        throw new BackupError('Backup is too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer());
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number) {
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function isEncrypted(bytes: Uint8Array): boolean {
  return MAGIC.every((b, i) => bytes[i] === b);
}

export async function encode(value: unknown, passphrase = ''): Promise<Uint8Array> {
  const json = new TextEncoder().encode(JSON.stringify(value));
  const gz = await pipe(json, new CompressionStream('gzip'), MAX_BACKUP_BYTES);
  if (!passphrase) return gz;
  const salt = crypto.getRandomValues(new Uint8Array(SALT));
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      gz as BufferSource,
    ),
  );
  const out = new Uint8Array(HEADER + cipher.length);
  out.set(MAGIC);
  new DataView(out.buffer).setUint32(MAGIC.length, PBKDF2_ITERATIONS);
  out.set(salt, MAGIC.length + 4);
  out.set(iv, MAGIC.length + 4 + SALT);
  out.set(cipher, HEADER);
  return out;
}

/** Throws BackupError with a user-readable message on any failure; never returns partial data. */
export async function decode(bytes: Uint8Array, passphrase = ''): Promise<unknown> {
  if (bytes.length > MAX_BACKUP_BYTES) throw new BackupError('File is too large to be a backup');
  let gz = bytes;
  if (isEncrypted(bytes)) {
    if (bytes.length < HEADER + TAG + MIN_GZIP_BYTES)
      throw new BackupError('Not a valid backup file');
    const iterations = new DataView(bytes.buffer, bytes.byteOffset).getUint32(MAGIC.length);
    // The key is derived before anything can be verified, so a crafted header could pick the
    // cost: allow at most twice ours (every backup so far used PBKDF2_ITERATIONS; raise both together).
    if (iterations < 1 || iterations > 2 * PBKDF2_ITERATIONS)
      throw new BackupError('Not a valid backup file');
    if (!passphrase)
      throw new BackupPassphraseRequired('This backup is encrypted: enter its passphrase');
    const salt = bytes.slice(MAGIC.length + 4, MAGIC.length + 4 + SALT);
    const iv = bytes.slice(MAGIC.length + 4 + SALT, HEADER);
    try {
      const key = await deriveKey(passphrase, salt, iterations);
      gz = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: iv as BufferSource },
          key,
          bytes.slice(HEADER) as BufferSource,
        ),
      );
    } catch {
      throw new BackupError('Wrong passphrase, or the file is damaged');
    }
  } else if (gz[0] !== 0x1f || gz[1] !== 0x8b) {
    throw new BackupError('Not a Vertically Challenged backup file');
  } else if (passphrase) {
    // Otherwise whoever serves the file could swap in a plain one and skip the passphrase.
    throw new BackupError('This backup is not encrypted: clear the passphrase to restore it');
  }
  let json: Uint8Array;
  try {
    json = await pipe(gz, new DecompressionStream('gzip'), MAX_BACKUP_JSON);
  } catch (err) {
    throw err instanceof BackupError ? err : new BackupError('The backup file is damaged');
  }
  try {
    return JSON.parse(new TextDecoder().decode(json));
  } catch {
    throw new BackupError('The backup file is damaged');
  }
}
