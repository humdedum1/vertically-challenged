import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, requiredAccess } from '../src/background/backup/scheduler';
import { encode } from '../src/backup/codec';
import { buildFullBackup } from '../src/backup/snapshot';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { listRemoteBackups, openRemoteBackup } from '../src/sidepanel/panels/settings/full-backup';

const api = vi.hoisted(() => ({
  firefox: false,
  permissions: { contains: vi.fn(), request: vi.fn() } as
    | { contains: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> }
    | undefined,
  storage: { local: { get: vi.fn(), set: vi.fn() } },
  runtime: { sendMessage: vi.fn() },
}));
vi.mock('wxt/browser', () => ({ browser: api }));
vi.mock('../src/shared/browser-urls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/browser-urls')>()),
  get FIREFOX() {
    return api.firefox;
  },
}));
vi.mock('../src/sidepanel/theme-registry.svelte', () => ({ isCustomId: () => false }));

const permissions = api.permissions as NonNullable<typeof api.permissions>;
const { contains, request } = permissions;
const name = 'vc-backup-20260101-000000-laptop.vcb';
const folderType = '<d:resourcetype><d:collection/></d:resourcetype>';
const row = (href: string, props: string, status = 200) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop>` +
  `<d:status>HTTP/1.1 ${status} Result</d:status></d:propstat></d:response>`;
const multi = (...rows: string[]) =>
  new Response(`<d:multistatus xmlns:d="DAV:">${rows.join('')}</d:multistatus>`, { status: 207 });
const login = { user: 'fixture', password: 'mock' };
const oxi = parseConfig({
  target: 'oxicloud',
  interval: 'off',
  oxicloud: { server: 'https://storage.example', folder: 'Backups', ...login },
});
const dav = parseConfig({
  target: 'webdav',
  webdav: { url: 'https://dav.example/Backups', ...login },
});

let methods: string[];
let payload: Uint8Array;
const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
  const { pathname: path } = new URL(url);
  methods.push(init?.method ?? 'GET');
  if (init?.method === 'GET') return new Response(payload as BodyInit);
  if (path === '/webdav/@drive/')
    return multi(row(path, `${folderType}<d:getetag>"root"</d:getetag>`));
  if (path === '/webdav/')
    return multi(row(path, `${folderType}<d:displayname>Personal</d:displayname>`));
  return multi(row(path, folderType), row(`${path}/${name}`, '<d:resourcetype/>', 403));
});

beforeEach(() => {
  api.firefox = false;
  api.permissions = permissions;
  methods = [];
  contains.mockReset().mockResolvedValue(false);
  // Granting makes the per-request check pass, as in a browser.
  request.mockReset().mockImplementation(async () => {
    contains.mockResolvedValue(true);
    return true;
  });
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  expect(methods.filter((m) => m !== 'PROPFIND' && m !== 'GET')).toEqual([]);
  expect(api.storage.local.set).not.toHaveBeenCalled();
  expect(api.runtime.sendMessage).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('restore access', () => {
  it('asks for exactly the saved origin, synchronously, with the schedule off', async () => {
    const listing = listRemoteBackups(oxi);
    expect(request.mock.calls).toEqual([[{ origins: ['https://storage.example/*'] }]]);
    await expect(listing).resolves.toEqual([name]);
    expect(methods).toEqual(['PROPFIND', 'PROPFIND', 'PROPFIND']);
  });

  it('opens and validates a candidate, asking again after revocation', async () => {
    const settings = { settings: DEFAULT_SETTINGS, themes: [], layouts: [], sessions: [] };
    payload = await encode(buildFullBackup({ ...settings, customCss: '' }, '1.0.0'), '');
    const opened = openRemoteBackup(oxi, name, '');
    expect(request).toHaveBeenCalledTimes(1);
    expect((await opened).ok).toBe(true);
    payload = new TextEncoder().encode('<html>not a backup</html>');
    expect((await openRemoteBackup(oxi, name, '')).ok).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    request.mockClear();
    expect(await openRemoteBackup(oxi, '../x', '')).toMatchObject({ ok: false });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([oxi, dav])('contacts nothing when access is denied or cancelled', async (cfg) => {
    request.mockReset().mockResolvedValue(false);
    await expect(listRemoteBackups(cfg)).rejects.toThrow('Permission was not granted');
    await expect(openRemoteBackup(cfg, name, '')).rejects.toThrow('Permission was not granted');
    expect(methods).toEqual([]);
  });

  it('still checks every OxiCloud request when access is revoked mid-read', async () => {
    request.mockReset().mockImplementation(async () => {
      contains.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      return true;
    });
    await expect(listRemoteBackups(oxi)).rejects.toThrow('origin permission is missing');
    expect(methods).toEqual(['PROPFIND']);
  });

  it('treats a failed OxiCloud permission request as a denial', async () => {
    request.mockReset().mockImplementation(() => {
      throw new Error('Invalid match pattern');
    });
    await expect(listRemoteBackups(oxi)).rejects.toThrow('Permission was not granted');
    expect(methods).toEqual([]);
  });

  it('blocks WebDAV list and restore when the grant is absent after a request exception', async () => {
    request.mockRejectedValue(new Error('Permission API failed'));
    await expect(listRemoteBackups(dav)).rejects.toThrow('Permission was revoked');
    await expect(openRemoteBackup(dav, name, '')).rejects.toThrow('Permission was revoked');
    expect(methods).toEqual([]);
  });

  it('checks that an existing WebDAV grant survives the list when requesting throws', async () => {
    request.mockImplementation(() => {
      throw new Error('Permission API failed');
    });
    contains.mockResolvedValueOnce(true);
    await expect(listRemoteBackups(dav)).rejects.toThrow('Permission was revoked');
    expect(methods).toEqual(['PROPFIND']);
  });

  it('lists WebDAV with a grant that is still present when requesting throws', async () => {
    request.mockRejectedValue(new Error('Permission API failed'));
    contains.mockResolvedValue(true);
    await expect(listRemoteBackups(dav)).resolves.toEqual([name]);
    expect(contains.mock.calls).toEqual([
      [{ origins: ['https://dav.example/*'] }],
      [{ origins: ['https://dav.example/*'] }],
    ]);
  });

  it('preserves Firefox WebDAV access on a nonstandard port with a rejected pattern', async () => {
    api.firefox = true;
    request.mockRejectedValue(new Error('Invalid match pattern'));
    const cfg = parseConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.example:8443/Backups', ...login },
    });
    await expect(listRemoteBackups(cfg)).resolves.toEqual([name]);
    expect(methods).toEqual(['PROPFIND']);
  });

  it('keeps the framed popup, which has no permissions API, within its existing checks', async () => {
    api.permissions = undefined;
    await expect(listRemoteBackups(oxi)).rejects.toThrow('origin permission is missing');
    expect(methods).toEqual([]);
    await expect(listRemoteBackups(dav)).resolves.toEqual([name]);
  });

  it.each([oxi, dav])(
    'contacts nothing when the destination changed during the prompt',
    async (cfg) => {
      let current = true;
      request.mockReset().mockImplementation(async () => {
        current = false;
        contains.mockResolvedValue(true);
        return true;
      });
      const same = () => current;
      await expect(listRemoteBackups(cfg, same)).rejects.toThrow('backup settings changed');
      current = true;
      await expect(openRemoteBackup(cfg, name, '', same)).rejects.toThrow(
        'backup settings changed',
      );
      expect(methods).toEqual([]);
    },
  );

  it('reads a saved WebDAV folder without a login, but still requires one to save', async () => {
    const saved = parseConfig({ target: 'webdav', webdav: { url: 'https://dav.example/Backups' } });
    await expect(listRemoteBackups(saved)).resolves.toEqual([name]);
    expect(request.mock.calls).toEqual([[{ origins: ['https://dav.example/*'] }]]);
    expect(() => requiredAccess(saved)).toThrow('Enter the WebDAV user and password');
    await expect(listRemoteBackups(parseConfig({ target: 'webdav' }))).rejects.toThrow(
      'valid https:// address',
    );
  });

  it('never prompts for Downloads or an incomplete destination', async () => {
    await expect(listRemoteBackups(parseConfig({}))).rejects.toThrow('Choose and save a server');
    await expect(
      listRemoteBackups({ ...oxi, oxicloud: { ...oxi.oxicloud, password: '' } }),
    ).rejects.toThrow('app password');
    expect(request).not.toHaveBeenCalled();
  });
});
