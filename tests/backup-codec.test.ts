import { describe, expect, it, vi } from 'vitest';
import {
  BackupError,
  decode,
  encode,
  MAX_BACKUP_BYTES,
  MAX_BACKUP_JSON,
} from '../src/backup/codec';

describe('backup codec streams', () => {
  it('round-trips both formats with no stream async iterator', async () => {
    const iterator = Object.getOwnPropertyDescriptor(
      ReadableStream.prototype,
      Symbol.asyncIterator,
    );
    Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
      configurable: true,
      value: undefined,
    });
    try {
      const value = { tabs: ['synthetic', 'três'] };
      for (const passphrase of ['', 'fixture passphrase']) {
        expect(await decode(await encode(value, passphrase), passphrase)).toEqual(value);
      }
    } finally {
      Reflect.deleteProperty(ReadableStream.prototype, Symbol.asyncIterator);
      if (iterator) Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, iterator);
    }
  });

  it.each([
    { direction: 'compression', cap: MAX_BACKUP_BYTES, run: () => encode({}) },
    {
      direction: 'decompression',
      cap: MAX_BACKUP_JSON,
      run: () => decode(Uint8Array.of(0x1f, 0x8b)),
    },
  ])('cancels oversize $direction output and preserves the size error', async ({ cap, run }) => {
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array(cap + 1));
    });
    const cancel = vi.fn(() => Promise.reject(new Error('cleanup failed')));
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const pipeThrough = vi
      .spyOn(ReadableStream.prototype, 'pipeThrough')
      .mockReturnValueOnce(stream);
    try {
      await expect(run()).rejects.toThrow(new BackupError('Backup is too large'));
      expect(pull).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    } finally {
      pipeThrough.mockRestore();
    }
  });

  it('still reports distinct errors for an oversize file and malformed gzip', async () => {
    await expect(decode(new Uint8Array(MAX_BACKUP_BYTES + 1))).rejects.toThrow(
      new BackupError('File is too large to be a backup'),
    );
    await expect(decode(Uint8Array.of(0x1f, 0x8b))).rejects.toThrow(
      new BackupError('The backup file is damaged'),
    );
  });
});
