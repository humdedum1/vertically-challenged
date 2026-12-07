// PR #47 review round 9 (item 73): WebDAV listings dev could read, and an S3 endpoint fragment
// that would let every generated name overwrite one existing object.
import { expect, it, vi } from 'vitest';
import { CONFIG_KEY, runBackup } from '../src/background/backup/scheduler';
import { decode, encode } from '../src/backup/codec';
import { backupName } from '../src/backup/retention';
import { buildFullBackup } from '../src/backup/snapshot';
import { s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';

const at = new Date('2026-01-02T00:00:00.000Z');
const device = 'desktop-1234567890';
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const original = () => encode(buildFullBackup(parts('old copy'), '1.3.0', at));
const filename = backupName(at, device);
const dav = { user: 'user', password: 'dummy', url: 'https://fixture.invalid/backups' };
const multi = (xml: string, prolog = '') =>
  new Response(`${prolog}<d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`, { status: 207 });
const href = (path: string, contents = '') =>
  `<d:response><d:href>${path}</d:href>${contents}</d:response>`;
const collection =
  '<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>' +
  '<d:status>HTTP/1.1 200 OK</d:status></d:propstat>';
const typedFile = collection.replace('<d:collection/>', '');

it('lists and restores a WebDAV listing with a bare DOCTYPE, as dev did', async () => {
  const bytes = await original();
  const fetcher: typeof fetch = async (url, init) => {
    if (init?.method === 'PROPFIND')
      return multi(
        href('/backups/', collection) + href(`/backups/${filename}`, typedFile),
        '<!DOCTYPE d:multistatus>',
      );
    expect(new URL(String(url)).pathname).toBe(`/backups/${filename}`);
    return new Response(bytes as BodyInit);
  };
  const target = webdavTarget(dav, fetcher);
  await expect(target.list?.()).resolves.toEqual([filename]);
  expect(await decode((await target.get?.(filename)) as Uint8Array)).toMatchObject({
    customCss: 'old copy',
  });
});

it('still refuses a DOCTYPE with an internal subset', async () => {
  const fetcher: typeof fetch = async () =>
    multi(href('/backups/', collection), '<!DOCTYPE d:multistatus [<!ENTITY x "y">]>');
  await expect(webdavTarget(dav, fetcher).list?.()).rejects.toThrow(/could not be read/);
});

it('shows no backups for an href-only empty WebDAV collection, as dev did', async () => {
  const fetcher: typeof fetch = async () => multi(href('/backups/'));
  await expect(webdavTarget(dav, fetcher).list?.()).resolves.toEqual([]);
});

it.each(['#copied-link', '#', '?x=1'])(
  'S3 refuses an endpoint with %s before any request',
  async (suffix) => {
    const object = `/bucket/${filename}`;
    const s3 = {
      endpoint: `https://fixture.invalid${object}${suffix}`,
      region: 'us-east-1',
      bucket: 'bucket',
      prefix: '',
      accessKey: 'dummy',
      secretKey: 'dummy',
    };
    const state: Record<string, unknown> = {
      [CONFIG_KEY]: { interval: 'daily', target: 's3', s3 },
    };
    const fetcher = vi.fn<typeof fetch>();
    const status = await runBackup({
      storage: {
        get: async (key: string) => ({ [key]: structuredClone(state[key]) }),
        set: async (value: Record<string, unknown>) => {
          Object.assign(state, structuredClone(value));
        },
      },
      version: '1.3.0',
      device: async () => device,
      now: () => at,
      collect: async () => parts('new copy'),
      target: (cfg) => s3Target(cfg.s3, fetcher),
    });
    expect(status.error).toMatch(/without \? or #/);
    expect(fetcher).not.toHaveBeenCalled();
  },
);
