import { afterEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/background/backup/scheduler';
import { encode } from '../src/backup/codec';
import { buildFullBackup } from '../src/backup/snapshot';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups, openRemoteBackup } from '../src/sidepanel/panels/settings/full-backup';

vi.mock('wxt/browser', () => ({
  browser: { permissions: { contains: async () => true, request: async () => true } },
}));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));
afterEach(() => vi.unstubAllGlobals());

it('can open a Dropbox backup after the picker’s first access token expires', async () => {
  const name = 'vc-backup-20260101-000000-laptop.vcb';
  const cfg = parseConfig({ target: 'dropbox', dropbox: { appKey: 'mock', refreshToken: 'mock' } });
  const bytes = await encode(
    buildFullBackup(
      {
        settings: DEFAULT_SETTINGS,
        themes: [],
        layouts: [],
        sessions: [],
        customCss: '',
      },
      '1.3.0',
    ),
    '',
  );
  let latestToken = 0;
  let expired = false;
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname === '/oauth2/token')
      return Response.json({ access_token: `mock-${++latestToken}` });
    if (pathname === '/2/files/list_folder') {
      return Response.json({ entries: [{ name }], has_more: false });
    }
    if (pathname !== '/2/files/download') throw new Error('unexpected fixture request');
    const bearer = new Headers(init?.headers).get('Authorization');
    if (expired && bearer === 'Bearer mock-1') return new Response(null, { status: 401 });
    return new Response(bytes as BodyInit);
  });
  await expect(listRemoteBackups(cfg)).resolves.toEqual([name]);
  expired = true;
  await expect(openRemoteBackup(cfg, name, '')).resolves.toMatchObject({ ok: true });
});
