import {
  destinationId,
  parseConfig,
  type StorageLike,
  UPLOADS_KEY,
  type Upload,
} from '../src/background/backup/scheduler';
import { sha256Hex } from '../src/backup/sigv4';

/** A storage.session stand-in whose browser session uploaded `files` to the target in `config`. */
export function uploadSession(
  config: unknown = {},
  files: Iterable<readonly [string, Uint8Array]> = [],
): StorageLike & { data: Record<string, unknown> } {
  const list = [...files];
  const data: Record<string, unknown> = {};
  const seeded = (async () => {
    const to = await destinationId(parseConfig(config));
    const uploads: Upload[] = [];
    for (const [name, bytes] of list) uploads.push({ name, to, sha256: await sha256Hex(bytes) });
    data[UPLOADS_KEY] = uploads;
  })();
  return {
    data,
    get: async (key) => {
      await seeded;
      return { [key]: structuredClone(data[key]) };
    },
    set: async (items) => void Object.assign(data, structuredClone(items)),
  };
}
