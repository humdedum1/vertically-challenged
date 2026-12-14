import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import { isNewTabUrl } from '../src/shared/browser-urls';

describe('isNewTabUrl', () => {
  it('recognises Chrome and Firefox new-tab pages', () => {
    for (const u of [
      'chrome://newtab/',
      'chrome://newtab',
      'about:newtab',
      'about:home',
      'about:privatebrowsing',
    ])
      expect(isNewTabUrl(u)).toBe(true);
  });
  it('rejects other pages', () => {
    for (const u of ['https://example.com/', 'about:blank', 'chrome://newtabx', '', undefined])
      expect(isNewTabUrl(u)).toBe(false);
  });
});

const api = vi.hoisted(() => {
  const event = { addListener: vi.fn() };
  const area = { get: async () => ({}), set: async () => {}, remove: async () => {} };
  return {
    tabs: {
      create: vi.fn(async () => ({ id: 2 })),
      remove: vi.fn(async () => {}),
      query: async () => [],
      onCreated: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
      onRemoved: event,
      onActivated: event,
      onMoved: event,
      onAttached: event,
      onDetached: event,
      onReplaced: event,
    },
    windows: { getAll: async () => [], onCreated: event, onRemoved: event, onFocusChanged: event },
    tabGroups: {
      query: async () => [],
      onCreated: event,
      onUpdated: event,
      onRemoved: event,
      onMoved: event,
    },
    runtime: {
      id: 'fixture-extension',
      getManifest: () => ({ version: '1.0.0' }),
      onStartup: event,
      onInstalled: event,
      onMessage: event,
      onConnect: event,
    },
    storage: { local: area, session: area, sync: { ...area, get: vi.fn() }, onChanged: event },
    alarms: {
      get: async () => undefined,
      clear: async () => {},
      create: async () => {},
      onAlarm: event,
    },
    action: { onClicked: event, setBadgeText: async () => {} },
    sidebarAction: {},
    history: { onVisitRemoved: event },
    contextMenus: { onClicked: event },
    commands: { onCommand: event },
  };
});
vi.mock('wxt/browser', () => ({ browser: api }));

describe('Firefox private new tab redirect', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  const newTabUrl = 'https://example.com/start';
  async function completeBeforeUrl(completedUrl: string | undefined) {
    vi.useFakeTimers();
    vi.stubEnv('FIREFOX', 'true');
    api.storage.sync.get.mockResolvedValue({
      settings: { ...DEFAULT_SETTINGS, tabs: { ...DEFAULT_SETTINGS.tabs, newTabUrl } },
    });
    startBackground();
    const tab = { id: 1, windowId: 5, index: 0, active: true, incognito: true, pinned: false };
    const create = api.tabs.onCreated.addListener.mock.calls[0]?.[0];
    const update = api.tabs.onUpdated.addListener.mock.calls[0]?.[0];
    if (!create || !update) throw new Error('Missing background tab listeners');
    create({ ...tab, url: 'about:blank' });
    update(tab.id, { status: 'complete' }, { ...tab, url: completedUrl });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.tabs.create).not.toHaveBeenCalled();
    const url = 'about:privatebrowsing';
    update(tab.id, { url }, { ...tab, url });
    await vi.advanceTimersByTimeAsync(0);
  }

  it.each(['about:blank', undefined, 'about:privatebrowsing'])(
    'redirects after an early complete with tab.url %s',
    async (url) => {
      await completeBeforeUrl(url);
      expect(api.tabs.create).toHaveBeenCalledWith({
        windowId: 5,
        index: 0,
        active: true,
        url: newTabUrl,
      });
      expect(api.tabs.remove).toHaveBeenCalledWith(1);
    },
  );

  it('forgets the tab when another page completes without a URL change event', async () => {
    await completeBeforeUrl('https://example.com/other');
    expect(api.tabs.create).not.toHaveBeenCalled();
  });
});
