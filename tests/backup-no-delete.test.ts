import './xml-dom';
// Item 73 (PR #47): the extension never deletes a remote backup by itself. Every remote target,
// at old keep counts, with many old copies, leftover upload evidence from an earlier version and a
// leftover cleanup-pending status, sends no DELETE (and no Dropbox delete call).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BackupConfig,
  CONFIG_KEY,
  parseConfig,
  runBackup,
  STATUS_KEY,
} from '../src/background/backup/scheduler';
import { encode } from '../src/backup/codec';
import { dropboxTarget } from '../src/backup/dropbox';
import { backupName } from '../src/backup/retention';
import { sha256Hex } from '../src/backup/sigv4';
import { buildFullBackup } from '../src/backup/snapshot';
import { oxicloudTarget, s3Target, webdavTarget } from '../src/backup/targets';
import { DEFAULT_SETTINGS } from '../src/settings/schema';

const device = 'desktop-ab12345678';
const parts = (customCss: string) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions: [],
  customCss,
});
const day = (d: number) => new Date(Date.UTC(2026, 0, d));
const configs: Record<string, Record<string, unknown>> = {
  webdav: {
    target: 'webdav',
    webdav: { url: 'https://dav.invalid/backups', user: 'u', password: 'p' },
  },
  oxicloud: {
    target: 'oxicloud',
    oxicloud: { server: 'https://oxi.invalid', user: 'u', password: 'p', folder: 'backups' },
  },
  s3: {
    target: 's3',
    s3: {
      endpoint: 'https://s3.eu-west-1.amazonaws.com',
      region: 'eu-west-1',
      bucket: 'vc-backups',
      prefix: 'vc',
      accessKey: 'a',
      secretKey: 's',
    },
  },
  dropbox: { target: 'dropbox', dropbox: { appKey: 'k', refreshToken: 'r' } },
};

type Store = Map<string, Uint8Array>;
const xml = (body: string, status = 207) =>
  new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });
const davRow = (href: string, props: string) =>
  `<response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`;

/** One in-memory server per target; every destructive request lands in `deletes`. */
function server(kind: string, files: Store, deletes: string[]) {
  const nameOf = (u: URL) => decodeURIComponent(u.pathname.split('/').at(-1) ?? '');
  const dav = (folder: string, extra: (u: URL, depth: string) => Response | undefined) =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const method = init?.method ?? 'GET';
      const depth = new Headers(init?.headers).get('Depth') ?? '';
      if (method === 'DELETE') {
        deletes.push(nameOf(u));
        files.delete(nameOf(u));
        return new Response(null, { status: 204 });
      }
      const special = extra(u, depth);
      if (special) return special;
      const name = nameOf(u);
      if (method === 'PUT') {
        files.set(name, new Uint8Array(init?.body as Uint8Array));
        return new Response(null, { status: 201 });
      }
      if (method === 'GET') {
        const f = files.get(name);
        return f
          ? new Response(f as BodyInit, { headers: { ETag: `"${name}"` } })
          : new Response(null, { status: 404 });
      }
      if (method === 'PROPFIND' && depth === '1')
        return xml(
          `<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:">${davRow(folder, '<resourcetype><collection/></resourcetype>')}${[
            ...files.keys(),
          ]
            .map((n) => davRow(`${folder}${n}`, '<resourcetype/>'))
            .join('')}</multistatus>`,
        );
      if (method === 'PROPFIND' && files.has(name))
        return xml(
          `<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:">${davRow(u.pathname, `<resourcetype/><getetag>"${name}"</getetag>`)}</multistatus>`,
        );
      return new Response(null, { status: 404 });
    }) as typeof fetch;
  if (kind === 'webdav') return dav('/backups/', () => undefined);
  if (kind === 'oxicloud')
    return dav('/webdav/backups/', (u, depth) => {
      if (depth !== '0') return;
      if (u.pathname === '/webdav/@drive/')
        return xml(
          `<multistatus xmlns="DAV:">${davRow('/webdav/@drive/', '<resourcetype><collection/></resourcetype><getetag>"root"</getetag>')}</multistatus>`,
        );
      if (u.pathname === '/webdav/')
        return xml(
          `<multistatus xmlns="DAV:">${davRow('/webdav/', '<resourcetype><collection/></resourcetype><displayname>My Drive</displayname>')}</multistatus>`,
        );
    });
  if (kind === 's3')
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const method = init?.method ?? 'GET';
      const name = nameOf(u);
      if (method === 'DELETE') {
        deletes.push(name);
        files.delete(name);
        return new Response(null, { status: 204 });
      }
      if (method === 'PUT') {
        files.set(name, new Uint8Array(init?.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      if (u.searchParams.get('list-type') === '2')
        return xml(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated><KeyCount>${files.size}</KeyCount>${[
            ...files.keys(),
          ]
            .map((n) => `<Contents><Key>vc/${n}</Key></Contents>`)
            .join('')}</ListBucketResult>`,
          200,
        );
      const f = files.get(name);
      return f
        ? new Response(f as BodyInit, { headers: { ETag: `"${name}"` } })
        : new Response(null, { status: 404 });
    }) as typeof fetch;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const arg = JSON.parse(new Headers(init?.headers).get('Dropbox-API-Arg') ?? '{}') as {
      path?: string;
    };
    const name = (arg.path ?? '').slice(1);
    if (path.includes('delete')) {
      const { path: p } = JSON.parse(String(init?.body)) as { path: string };
      deletes.push(p.slice(1));
      files.delete(p.slice(1));
      return Response.json({});
    }
    if (path === '/oauth2/token') return Response.json({ access_token: 't' });
    if (path === '/2/files/list_folder')
      return Response.json({
        entries: [...files.keys()].map((n) => ({ name: n })),
        has_more: false,
      });
    if (path === '/2/files/upload') {
      files.set(name, new Uint8Array(init?.body as Uint8Array));
      return Response.json({});
    }
    if (path === '/2/files/download') {
      const f = files.get(name);
      return f
        ? new Response(f as BodyInit, {
            headers: { 'Dropbox-API-Result': JSON.stringify({ rev: `r${name.length}` }) },
          })
        : new Response(null, { status: 409 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

function target(kind: string, cfg: BackupConfig, f: typeof fetch) {
  if (kind === 'webdav') return webdavTarget(cfg.webdav, f);
  if (kind === 's3') return s3Target(cfg.s3, f);
  if (kind === 'dropbox') return dropboxTarget(cfg.dropbox, f);
  vi.stubGlobal('fetch', f);
  return oxicloudTarget(cfg.oxicloud, async () => true);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('no automatic deletion of remote backups', () => {
  for (const kind of Object.keys(configs))
    for (const keep of [1, 3, 7])
      for (const force of [false, true])
        it(`${kind}, keep ${keep}, ${force ? 'Back up now' : 'alarm'}: no delete`, async () => {
          const raw = { ...configs[kind], interval: 'daily', keep };
          const cfg = parseConfig(raw);
          const files: Store = new Map();
          // Old, valid copies from this device, all recorded as this session's uploads: as many as
          // b6da901's cleanup read budget (keep + 5 with the new one) let it prune.
          for (let d = 1; d <= keep + 4; d++)
            files.set(
              backupName(day(d), device, `0000000${d % 10}`),
              await encode(buildFullBackup(parts(`old ${d}`), '1.3.0', day(d))),
            );
          const before = [...files.keys()];
          const to = await sha256Hex(JSON.stringify([cfg.target, cfg[cfg.target as 'webdav']]));
          const uploads = await Promise.all(
            before.map(async (name) => ({
              name,
              to,
              sha256: await sha256Hex(files.get(name) ?? ''),
            })),
          );
          const session: Record<string, unknown> = { 'vc:backup:uploads': uploads };
          const state: Record<string, unknown> = {
            [CONFIG_KEY]: raw,
            // Left by an earlier build of this PR: cleanup pending after a confirmed backup.
            [STATUS_KEY]: {
              version: 1,
              at: day(12).getTime(),
              name: before.at(-1),
              hash: 'old',
              to: 'x',
              cleanup: 'pending',
            },
          };
          const deletes: string[] = [];
          const fetcher = server(kind, files, deletes);
          const deps = {
            storage: {
              get: async (k: string) => ({ [k]: structuredClone(state[k]) }),
              set: async (p: Record<string, unknown>) =>
                void Object.assign(state, structuredClone(p)),
            },
            // What src/background/index.ts may still pass; it must not enable any deletion.
            session: {
              get: async (k: string) => ({ [k]: structuredClone(session[k]) }),
              set: async (p: Record<string, unknown>) =>
                void Object.assign(session, structuredClone(p)),
            },
            target: (c: BackupConfig) => target(kind, c, fetcher),
            device: async () => device,
            version: '1.3.0',
            collect: async () => parts('new'),
            now: () => day(20),
          };
          const status = await runBackup(deps, force);
          expect(deletes).toEqual([]);
          expect(status.error).toBeUndefined();
          expect(status.name).toMatch(/^vc-backup-20260120-/);
          expect([...files.keys()]).toEqual([...before, status.name]);
          expect(state[STATUS_KEY]).not.toHaveProperty('cleanup');
        });
});
