import { beforeEach, expect, it, vi } from 'vitest';
import { type CommandDeps, runCommand } from '../src/background/commands';
import { type PanelMessage, parsePanelMessage } from '../src/shared/protocol';
import { groupMenu, tabMenu } from '../src/sidepanel/model/menus';
import { buildPanelRows } from '../src/sidepanel/model/rows';
import { group, tab } from './helpers';

const api = vi.hoisted(() => ({
  tabs: { get: vi.fn(), query: vi.fn(), move: vi.fn(), update: vi.fn(), remove: vi.fn() },
  windows: { get: vi.fn(), remove: vi.fn() },
  bookmarks: { create: vi.fn() },
  sessions: { getRecentlyClosed: vi.fn(), restore: vi.fn() },
}));
vi.mock('wxt/browser', () => ({ browser: api }));

const platform = vi.hoisted(() => ({ firefox: false }));
vi.mock('../src/shared/browser-urls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/browser-urls')>()),
  get FIREFOX() {
    return platform.firefox;
  },
}));

beforeEach(() => {
  platform.firefox = false;
  vi.resetAllMocks();
});

it('offers grouping and adds the whole normal-tab selection to Staples', () => {
  const sent: PanelMessage[] = [];
  const tabs = [tab(7), tab(8), tab(9)];
  const items = tabMenu({
    target: tab(8),
    tabs,
    allTabs: tabs,
    groups: [],
    windows: [],
    homeWindowId: 1,
    whitelist: [],
    essentialsCount: 2,
    pinned: [],
    send: (message) => sent.push(message),
    onNewGroup: () => {},
    onWhitelist: () => {},
  });
  for (const label of ['Add to Staples', 'Group tabs by website']) {
    const entry = items.find((item) => item.type === 'item' && item.label === label);
    expect(entry?.type).toBe('item');
    if (entry?.type === 'item') entry.onselect();
  }
  expect(sent).toEqual([
    { type: 'pinTabs', tabIds: [7, 8, 9], windowId: 1, dest: { zone: 'essentials', index: 2 } },
    { type: 'autoGroup', windowId: 1 },
  ]);
});

it('suspends active and inactive tabs in the chosen group', () => {
  const sent: PanelMessage[] = [];
  const items = groupMenu({
    group: group(4),
    tabs: [tab(1, { groupId: 4, active: true }), tab(2, { groupId: 4 }), tab(3)],
    send: (message) => sent.push(message),
    onRename: () => {},
  });
  const entry = items.find((item) => item.type === 'item' && item.label === 'Suspend all');
  expect(entry?.type).toBe('item');
  if (entry?.type === 'item') {
    expect(entry.disabled).toBe(false);
    entry.onselect();
  }
  expect(sent).toEqual([{ type: 'discard', tabIds: [1, 2] }]);
});

it('disables group suspend when all group tabs are discarded', () => {
  const items = groupMenu({
    group: group(4),
    tabs: [tab(1, { groupId: 4, discarded: true }), tab(2)],
    send: () => {},
    onRename: () => {},
  });
  expect(items.find((item) => item.type === 'item' && item.label === 'Suspend all')).toMatchObject({
    disabled: true,
  });
});

it('pins the selected tabs directly into a nested folder', () => {
  const sent: PanelMessage[] = [];
  const items = tabMenu({
    target: tab(8),
    tabs: [tab(8), tab(9)],
    allTabs: [tab(8), tab(9)],
    essentialsCount: 0,
    groups: [],
    windows: [],
    homeWindowId: 1,
    whitelist: [],
    pinned: [
      {
        kind: 'folder',
        id: 'faaaaaaaaaa',
        name: 'Work',
        icon: 'work',
        collapsed: true,
        children: [
          {
            kind: 'folder',
            id: 'fbbbbbbbbbb',
            name: 'Research',
            icon: 'book',
            collapsed: true,
            children: [],
          },
        ],
      },
    ],
    send: (message) => sent.push(message),
    onNewGroup: () => {},
    onWhitelist: () => {},
  });
  const submenu = items.find((item) => item.type === 'submenu' && item.label === 'Pin to folder');
  expect(submenu?.type).toBe('submenu');
  if (submenu?.type !== 'submenu') return;
  const entry = submenu.items.find(
    (item) => item.type === 'item' && item.label === 'Work / Research',
  );
  expect(entry?.type).toBe('item');
  if (entry?.type === 'item') entry.onselect();
  expect(sent).toEqual([
    {
      type: 'pinTabs',
      tabIds: [8, 9],
      windowId: 1,
      dest: { zone: 'pinned', folderId: 'fbbbbbbbbbb', index: 0 },
    },
  ]);
});

const FIREFOX_LABELS = [
  'Bookmark tab',
  'Move tab',
  'Select all tabs',
  'Reopen closed tab',
  'Close duplicate tabs',
];

it('hides Firefox-only tab menu entries on Chrome', () => {
  platform.firefox = false;
  const [t1, t2, t3] = [tab(1), tab(2), tab(3)] as const;
  const items = tabMenu({
    target: t2,
    tabs: [t2],
    allTabs: [t1, t2, t3],
    essentialsCount: 0,
    pinned: [],
    groups: [],
    windows: [],
    homeWindowId: 1,
    whitelist: [],
    send: () => {},
    onNewGroup: () => {},
    onWhitelist: () => {},
    onSelectAll: () => {},
  });
  const labels = items.flatMap((i) => (i.type === 'item' || i.type === 'submenu' ? [i.label] : []));
  for (const label of FIREFOX_LABELS) {
    expect(labels).not.toContain(label);
  }
});

it('shows Firefox native tab actions and routes single-tab and multi-select commands', () => {
  platform.firefox = true;
  const sent: PanelMessage[] = [];
  let selectedAll = 0;
  const [t1, t2, t3] = [tab(1), tab(2), tab(3)] as const;
  const items = tabMenu({
    target: t2,
    tabs: [t1, t2],
    allTabs: [t1, t2, t3],
    essentialsCount: 0,
    pinned: [],
    groups: [],
    windows: [],
    homeWindowId: 1,
    whitelist: [],
    send: (m) => sent.push(m),
    onNewGroup: () => {},
    onWhitelist: () => {},
    onSelectAll: () => {
      selectedAll++;
    },
  });

  const bookmark = items.find((i) => i.type === 'item' && i.label === 'Bookmark tabs (2)');
  expect(bookmark?.type).toBe('item');
  if (bookmark?.type === 'item') {
    expect(bookmark.disabled).toBe(false);
    bookmark.onselect();
  }

  const moveMenu = items.find((i) => i.type === 'submenu' && i.label === 'Move tab');
  expect(moveMenu?.type).toBe('submenu');
  if (moveMenu?.type === 'submenu') {
    const start = moveMenu.items.find((i) => i.type === 'item' && i.label === 'Move to start');
    const end = moveMenu.items.find((i) => i.type === 'item' && i.label === 'Move to end');
    expect(start).toMatchObject({ type: 'item', disabled: true });
    expect(end).toMatchObject({ type: 'item', disabled: false });
    if (end?.type === 'item') end.onselect();
  }

  const selectAll = items.find((i) => i.type === 'item' && i.label === 'Select all tabs');
  expect(selectAll).toMatchObject({ type: 'item', disabled: false });
  if (selectAll?.type === 'item') selectAll.onselect();

  const reopen = items.find((i) => i.type === 'item' && i.label === 'Reopen closed tab');
  expect(reopen).toMatchObject({ type: 'item', disabled: false });
  if (reopen?.type === 'item') reopen.onselect();

  const closeDups = items.find((i) => i.type === 'item' && i.label === 'Close duplicate tabs');
  expect(closeDups).toMatchObject({ type: 'item', disabled: false });
  if (closeDups?.type === 'item') closeDups.onselect();

  expect(selectedAll).toBe(1);
  expect(sent).toEqual([
    { type: 'bookmarkTabs', tabIds: [1, 2] },
    { type: 'moveToEdge', tabIds: [1, 2], edge: 'end' },
    { type: 'reopenClosedTab', windowId: 1 },
    { type: 'closeTabDuplicates', tabIds: [1, 2] },
  ]);
});

it.each([
  { first: 0, second: 0, start: true, end: false },
  { first: 2, second: 2, start: false, end: true },
  { first: 0, second: 2, start: false, end: false },
  { first: 2, second: 0, start: false, end: false },
  { first: 0, second: 'unknown', start: false, end: false },
  { first: 2, second: 'unknown', start: false, end: false },
] as const)(
  'sets Firefox move-to-edge availability for tabs at $first and $second in separate windows',
  ({ first, second, start, end }) => {
    platform.firefox = true;
    const firstWindow = [tab(1), tab(2), tab(3)] as const;
    const secondWindow = [
      tab(4, { windowId: 2 }),
      tab(5, { windowId: 2 }),
      tab(6, { windowId: 2 }),
    ] as const;
    const windowViewById = new Map([[1, { tabs: firstWindow }]]);
    if (second !== 'unknown') windowViewById.set(2, { tabs: secondWindow });
    const items = tabMenu({
      target: firstWindow[first],
      tabs: [firstWindow[first], secondWindow[second === 'unknown' ? 0 : second]],
      allTabs: firstWindow,
      windowViewById,
      essentialsCount: 0,
      pinned: [],
      groups: [],
      windows: [],
      homeWindowId: 1,
      whitelist: [],
      send: () => {},
      onNewGroup: () => {},
      onWhitelist: () => {},
    });
    const moveMenu = items.find((item) => item.type === 'submenu' && item.label === 'Move tab');
    expect(moveMenu).toMatchObject({
      type: 'submenu',
      items: [
        { type: 'item', label: 'Move to start', disabled: start },
        { type: 'item', label: 'Move to end', disabled: end },
      ],
    });
  },
);

it('disables bookmarking and reopening closed tabs in incognito on Firefox', () => {
  platform.firefox = true;
  const sent: PanelMessage[] = [];
  const priv = tab(5, { incognito: true });
  const items = tabMenu({
    target: priv,
    tabs: [priv],
    allTabs: [priv],
    essentialsCount: 0,
    pinned: [],
    groups: [],
    windows: [],
    homeWindowId: 1,
    whitelist: [],
    send: (m) => sent.push(m),
    onNewGroup: () => {},
    onWhitelist: () => {},
    onSelectAll: () => {},
  });
  for (const label of ['Bookmark tab', 'Reopen closed tab', 'Select all tabs']) {
    const entry = items.find((i) => i.type === 'item' && i.label === label);
    expect(entry).toMatchObject({ type: 'item', disabled: true });
    if (entry?.type === 'item') entry.onselect();
  }
  expect(sent).toEqual([]);
});

it('validates the new Firefox tab menu protocol messages', () => {
  expect(parsePanelMessage({ type: 'bookmarkTabs', tabIds: [1, 2] })).toEqual({
    type: 'bookmarkTabs',
    tabIds: [1, 2],
  });
  expect(parsePanelMessage({ type: 'bookmarkTabs', tabIds: [] })).toBeNull();
  expect(parsePanelMessage({ type: 'moveToEdge', tabIds: [3], edge: 'start' })).toEqual({
    type: 'moveToEdge',
    tabIds: [3],
    edge: 'start',
  });
  expect(parsePanelMessage({ type: 'moveToEdge', tabIds: [3], edge: 'middle' })).toBeNull();
  expect(parsePanelMessage({ type: 'reopenClosedTab', windowId: 7 })).toEqual({
    type: 'reopenClosedTab',
    windowId: 7,
  });
  expect(parsePanelMessage({ type: 'reopenClosedTab', windowId: -1 })).toBeNull();
  expect(parsePanelMessage({ type: 'closeTabDuplicates', tabIds: [4, 5] })).toEqual({
    type: 'closeTabDuplicates',
    tabIds: [4, 5],
  });
  expect(parsePanelMessage({ type: 'closeTabDuplicates', tabIds: [] })).toBeNull();
});

it('runs bookmarkTabs, moveToEdge, and reopenClosedTab while blocking incognito leaks', async () => {
  api.tabs.get.mockImplementation(async (id: number) => ({
    id,
    windowId: 1,
    index: id,
    pinned: false,
    incognito: id === 99,
    title: `Tab ${id}`,
    url: `https://example.com/${id}`,
  }));
  const okNotice = await runCommand({ type: 'bookmarkTabs', tabIds: [1, 2] }, {} as CommandDeps);
  expect(okNotice).toBe('Bookmarked 2 tabs');
  expect(api.bookmarks.create.mock.calls).toEqual([
    [{ title: 'Tab 1', url: 'https://example.com/1' }],
    [{ title: 'Tab 2', url: 'https://example.com/2' }],
  ]);

  api.bookmarks.create.mockClear();
  await runCommand({ type: 'bookmarkTabs', tabIds: [99] }, {} as CommandDeps);
  expect(api.bookmarks.create).not.toHaveBeenCalled();

  api.tabs.query.mockResolvedValue([
    { id: 1, index: 0, pinned: false },
    { id: 2, index: 1, pinned: false },
    { id: 3, index: 2, pinned: false },
  ]);
  await runCommand({ type: 'moveToEdge', tabIds: [2, 3], edge: 'start' }, {} as CommandDeps);
  expect(api.tabs.move.mock.calls).toEqual([
    [3, { index: 0 }],
    [2, { index: 0 }],
  ]);

  platform.firefox = true;
  api.windows.get.mockResolvedValueOnce({ id: 1, incognito: true });
  await runCommand({ type: 'reopenClosedTab', windowId: 1 }, {} as CommandDeps);
  expect(api.sessions.getRecentlyClosed).not.toHaveBeenCalled();

  api.windows.get.mockResolvedValueOnce({ id: 1, incognito: false });
  api.sessions.getRecentlyClosed.mockResolvedValueOnce([
    { tab: { sessionId: 'priv', incognito: true, windowId: 1 } },
    { tab: { sessionId: 'other', incognito: false, windowId: 2 } },
    { tab: { sessionId: 'unknown', incognito: false } },
    { tab: { sessionId: 'norm', incognito: false, windowId: 1 } },
  ]);
  api.sessions.restore.mockResolvedValueOnce({ tab: { id: 10, incognito: false, windowId: 1 } });
  await runCommand({ type: 'reopenClosedTab', windowId: 1 }, {} as CommandDeps);
  expect(api.sessions.restore).toHaveBeenCalledWith('norm');

  const winTabs = [
    { id: 10, windowId: 1, index: 0, pinned: true, active: false, url: 'https://a.test' },
    { id: 11, windowId: 1, index: 1, pinned: false, active: true, url: 'https://a.test' },
    { id: 12, windowId: 1, index: 2, pinned: false, active: false, url: 'https://a.test' },
    { id: 13, windowId: 1, index: 3, pinned: false, active: false, url: 'https://b.test' },
    { id: 14, windowId: 1, index: 4, pinned: false, active: false, url: 'https://b.test' },
  ];
  api.tabs.get.mockImplementation(async (id: number) => winTabs.find((t) => t.id === id));
  api.tabs.query.mockResolvedValue(winTabs);
  const dupNotice = await runCommand(
    { type: 'closeTabDuplicates', tabIds: [12] },
    {} as CommandDeps,
  );
  expect(dupNotice).toBe('Closed 1 duplicate tab');
  expect(api.tabs.remove).toHaveBeenCalledWith([11]);
});

it('enables Firefox actions when some selected tabs are in a different window', () => {
  platform.firefox = true;
  const local = [tab(1), tab(2)] as const;
  const remote = tab(3, { windowId: 2 });
  const selectAll = vi.fn();
  const send = vi.fn();
  const menu = tabMenu({
    target: local[0],
    tabs: [local[0], remote],
    allTabs: local,
    groups: [],
    windows: [],
    homeWindowId: 1,
    whitelist: [],
    essentialsCount: 0,
    pinned: [],
    send,
    onNewGroup: () => {},
    onWhitelist: () => {},
    onSelectAll: selectAll,
  });
  const select = menu.find((entry) => entry.type === 'item' && entry.label === 'Select all tabs');
  expect(select).toMatchObject({ type: 'item', disabled: false });
  if (select?.type === 'item') select.onselect();
  expect(selectAll).toHaveBeenCalledOnce();

  const move = menu.find((entry) => entry.type === 'submenu' && entry.label === 'Move tab');
  const start = move?.type === 'submenu' ? move.items[0] : undefined;
  expect(start).toMatchObject({ type: 'item', label: 'Move to start', disabled: false });
  if (start?.type === 'item') start.onselect();
  expect(send).toHaveBeenCalledWith({ type: 'moveToEdge', tabIds: [1, 3], edge: 'start' });
});

it('does not reopen a session from another or unknown window', async () => {
  platform.firefox = true;
  api.windows.get.mockResolvedValue({ id: 1, incognito: false });
  api.sessions.getRecentlyClosed.mockResolvedValue([
    { tab: { sessionId: 'other', windowId: 2, incognito: false } },
    { tab: { sessionId: 'unknown', incognito: false } },
  ]);
  const result = await runCommand({ type: 'reopenClosedTab', windowId: 1 }, {} as CommandDeps);
  expect(result).toBe('No recently closed tab in this window');
  expect(api.sessions.restore).not.toHaveBeenCalled();
});

it('moves a layout-managed pin in the native strip while preserving the panel layout order', async () => {
  const first = { ...tab(1, { pinned: true }), index: 0 };
  const second = { ...tab(2, { pinned: true }), index: 1 };
  const tabs = [first, second];
  const layout = {
    id: 'laaaaaaaaaa',
    name: null,
    collapsed: [],
    incognito: false,
    lastUsed: 0,
    essentials: [],
    pinned: tabs.map((t) => ({
      kind: 'item' as const,
      id: `i${t.id}`,
      tabId: t.id,
      homeUrl: t.url,
      lastUrl: t.url,
      title: t.title,
    })),
  };
  const panelOrder = () =>
    buildPanelRows(
      [{ info: { id: 1, incognito: false, focused: true }, tabs, groups: [], layout }],
      1,
      { tilesPerRow: 4 },
    )
      .filter((row) => row.kind === 'pin')
      .map((row) => row.tab?.id);
  const before = panelOrder();
  expect(before).toEqual([1, 2]);
  api.tabs.get.mockResolvedValue(second);
  api.tabs.query.mockResolvedValue(tabs);
  api.tabs.move.mockImplementation(async (id: number, { index }: { index: number }) => {
    expect(id).toBe(second.id);
    tabs.splice(index, 0, ...tabs.splice(1, 1));
    tabs.forEach((t, i) => {
      t.index = i;
    });
  });

  await runCommand({ type: 'moveToEdge', tabIds: [2], edge: 'start' }, {} as CommandDeps);
  expect(tabs.map((t) => t.id)).toEqual([2, 1]);
  expect(panelOrder()).toEqual(before);
});

it('leaves duplicates alone when the selected tab leaves before its window is queried', async () => {
  const selected = tab(1, { url: 'https://a.test' });
  api.tabs.get.mockResolvedValue(selected);
  api.tabs.query.mockImplementation(async () => {
    selected.windowId = 2;
    return [tab(2, { url: selected.url }), tab(3, { url: selected.url })];
  });

  const result = await runCommand({ type: 'closeTabDuplicates', tabIds: [1] }, {} as CommandDeps);
  expect(result).toBe('No duplicate tabs');
  expect(api.tabs.query).toHaveBeenCalledExactlyOnceWith({ windowId: 1 });
  expect(api.tabs.remove).not.toHaveBeenCalled();
});
