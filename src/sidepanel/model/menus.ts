import {
  canMoveToEdge,
  type Edge,
  isBookmarkableUrl,
  type SortKey,
} from '../../background/tab-tools';
import { FIREFOX, isNewTabUrl } from '../../shared/browser-urls';
import { hostOf, matchesHostPattern } from '../../shared/host-pattern';
import {
  FOLDER_ICONS,
  MAX_FOLDER_DEPTH,
  type PinFolder,
  type PinItem,
  type PinNode,
  type WindowLayout,
} from '../../shared/layout';
import type { PanelMessage } from '../../shared/protocol';
import { snoozePresets } from '../../shared/snooze';
import { GROUP_COLORS, type GroupInfo, type TabInfo, type WindowInfo } from '../../shared/types';
import type { MenuItem } from '../components/menu-types';

export interface TabMenuContext {
  /** The tab the menu was opened on. */
  target: TabInfo;
  /** What actions apply to: the selection if the target is in it, else just the target. */
  tabs: TabInfo[];
  /** Tabs in the target window. */
  allTabs: readonly TabInfo[];
  /** Provides tab order for selections spanning other windows. */
  windowViewById?: ReadonlyMap<number, { tabs: readonly TabInfo[] }>;
  essentialsCount: number;
  pinned: readonly PinNode[];
  groups: readonly GroupInfo[];
  send: (msg: PanelMessage) => void;
  /** Called after "Add to new group" so the UI can open the rename field once it appears. */
  onNewGroup: (tabIds: number[]) => void;
  /** All normal windows (for "Move to window"), and the one this panel lives in. */
  windows: readonly WindowInfo[];
  homeWindowId: number | null;
  /** Current never-auto-suspend host patterns. */
  whitelist: readonly string[];
  onWhitelist: (host: string, add: boolean) => void;
  /** Selects every tab in the target tab's window (used by Firefox's "Select all tabs"). */
  onSelectAll?: () => void;
}

/** Display order shared by the tree and the menus: home window first, then by id. */
export function orderedWindows(
  windows: readonly WindowInfo[],
  homeId: number | null,
): WindowInfo[] {
  return [...windows].sort((a, b) => (a.id === homeId ? -1 : b.id === homeId ? 1 : a.id - b.id));
}

export function windowLabel(number: number, isHome: boolean): string {
  return isHome ? 'This window' : `Window ${number}`;
}

const SEP: MenuItem = { type: 'separator' };

export function tabMenu(c: TabMenuContext): MenuItem[] {
  const ids = c.tabs.map((t) => t.id);
  const selected = new Set(ids);
  const allPinned = c.tabs.every((t) => t.pinned);
  const allMuted = c.tabs.every((t) => t.muted);
  const anyGrouped = c.tabs.some((t) => t.groupId !== -1);
  const last = c.allTabs[c.allTabs.length - 1];
  const newGroup = () => {
    c.onNewGroup(ids);
    c.send({ type: 'group', tabIds: ids, groupId: null });
  };
  const n = ids.length;
  const plural = n > 1 ? ` (${n})` : '';
  const anyIncognito = c.tabs.some((t) => t.incognito);
  const bookmarkable = c.tabs.filter((t) => !t.incognito && isBookmarkableUrl(t.url));
  const suspendable = c.tabs.filter((t) => !t.discarded).map((t) => t.id);
  const canMoveSelectionToEdge = (edge: Edge) =>
    [...new Set(c.tabs.map((tab) => tab.windowId))].some((windowId) => {
      const windowTabs =
        windowId === c.target.windowId ? c.allTabs : c.windowViewById?.get(windowId)?.tabs;
      // Without that window's strip, leave Move available: the worker checks each live strip.
      return windowTabs === undefined || canMoveToEdge(windowTabs, c.tabs, edge);
    });
  const host = hostOf(c.target.url);
  const listed = host !== null && c.whitelist.includes(host);
  const covered = host !== null && !listed && matchesHostPattern(c.target.url, c.whitelist);
  const moveTargets = orderedWindows(c.windows, c.homeWindowId)
    .map((w, i) => ({ w, number: i + 1 }))
    .filter(({ w }) => w.id !== c.target.windowId && w.incognito === c.target.incognito);
  const moveTo = (windowId: number) =>
    c.send({
      type: 'move',
      tabIds: ids,
      target: { windowId, beforeTabId: null, groupId: -1, pinned: null },
    });

  const folders: MenuItem[] = [];
  const visitFolders = (nodes: readonly PinNode[], path = ''): void => {
    for (const node of nodes) {
      if (node.kind !== 'folder') continue;
      const label = path ? `${path} / ${node.name}` : node.name;
      folders.push({
        type: 'item',
        label,
        icon: node.icon,
        onselect: () =>
          c.send({
            type: 'pinTabs',
            tabIds: ids,
            windowId: c.target.windowId,
            dest: { zone: 'pinned', folderId: node.id, index: node.children.length },
          }),
      });
      visitFolders(node.children, label);
    }
  };
  visitFolders(c.pinned);
  const items: MenuItem[] = [
    {
      type: 'item',
      label: 'New tab below',
      onselect: () =>
        c.send({ type: 'newTab', windowId: c.target.windowId, afterTabId: c.target.id }),
    },
    {
      type: 'item',
      label: `Reload${plural}`,
      onselect: () => c.send({ type: 'reload', tabIds: ids }),
    },
    {
      type: 'item',
      label: `Duplicate${plural}`,
      onselect: () => {
        for (const id of ids) c.send({ type: 'duplicate', tabId: id });
      },
    },
    {
      type: 'item',
      label: allPinned ? `Unpin${plural}` : `Pin${plural}`,
      onselect: () => c.send({ type: 'setPinned', tabIds: ids, pinned: !allPinned }),
    },
    {
      type: 'item',
      label: allMuted ? `Unmute${plural}` : `Mute${plural}`,
      onselect: () => c.send({ type: 'setMuted', tabIds: ids, muted: !allMuted }),
    },
    ...(FIREFOX
      ? [
          {
            type: 'item' as const,
            label: n > 1 ? `Bookmark tabs${plural}` : 'Bookmark tab',
            disabled: anyIncognito || bookmarkable.length === 0,
            onselect: () => {
              if (!anyIncognito && bookmarkable.length > 0) {
                c.send({ type: 'bookmarkTabs', tabIds: bookmarkable.map((t) => t.id) });
              }
            },
          },
        ]
      : []),
    SEP,
    {
      type: 'item',
      label: 'Add to Staples',
      onselect: () =>
        c.send({
          type: 'pinTabs',
          tabIds: ids,
          windowId: c.target.windowId,
          dest: { zone: 'essentials', index: c.essentialsCount },
        }),
    },
    ...(folders.length
      ? [{ type: 'submenu' as const, label: 'Pin to folder', items: folders }]
      : []),
    {
      type: 'item',
      label: 'Group tabs by website',
      onselect: () => c.send({ type: 'autoGroup', windowId: c.target.windowId }),
    },
    { type: 'item', label: 'Add to new group', onselect: newGroup },
    {
      type: 'submenu',
      label: 'Move to group',
      items: [
        ...c.groups.map<MenuItem>((g) => ({
          type: 'item',
          label: g.title || 'Unnamed group',
          dot: `var(--g-${g.color})`,
          onselect: () => c.send({ type: 'group', tabIds: ids, groupId: g.id }),
        })),
        ...(c.groups.length ? [SEP] : []),
        { type: 'item', label: 'New group', onselect: newGroup },
      ],
    },
  ];
  if (anyGrouped) {
    items.push({
      type: 'item',
      label: 'Remove from group',
      onselect: () => c.send({ type: 'ungroup', tabIds: ids }),
    });
  }
  items.push(
    {
      type: 'submenu',
      label: 'Move to window',
      items: [
        ...moveTargets.map<MenuItem>(({ w, number }) => ({
          type: 'item',
          label: windowLabel(number, w.id === c.homeWindowId),
          onselect: () => moveTo(w.id),
        })),
        ...(moveTargets.length ? [SEP] : []),
        {
          type: 'item',
          label: 'New window',
          onselect: () => c.send({ type: 'moveToNewWindow', tabIds: ids }),
        },
      ],
    },
    ...(FIREFOX
      ? [
          {
            type: 'submenu' as const,
            label: 'Move tab',
            items: [
              {
                type: 'item' as const,
                label: 'Move to start',
                disabled: !canMoveSelectionToEdge('start'),
                onselect: () => c.send({ type: 'moveToEdge', tabIds: ids, edge: 'start' }),
              },
              {
                type: 'item' as const,
                label: 'Move to end',
                disabled: !canMoveSelectionToEdge('end'),
                onselect: () => c.send({ type: 'moveToEdge', tabIds: ids, edge: 'end' }),
              },
            ],
          },
        ]
      : []),
    SEP,
    {
      type: 'submenu',
      label: 'Snooze',
      // Incognito tabs are never stored, so they can't be put away.
      items: c.tabs.some((t) => t.incognito)
        ? [
            {
              type: 'item',
              label: 'Not available in incognito',
              disabled: true,
              onselect: () => {},
            },
          ]
        : snoozePresets(new Date()).map<MenuItem>((p) => ({
            type: 'item',
            label: p.label,
            onselect: () => c.send({ type: 'snooze', tabIds: ids, wakeAt: p.at }),
          })),
    },
    {
      type: 'item',
      label: `Suspend${suspendable.length > 1 ? ` (${suspendable.length})` : ''}`,
      disabled: suspendable.length === 0,
      onselect: () => c.send({ type: 'discard', tabIds: suspendable }),
    },
    {
      type: 'item',
      label: 'Suspend other tabs',
      disabled: c.allTabs.length < 2,
      onselect: () => c.send({ type: 'discardOthers', tabId: c.target.id }),
    },
    {
      type: 'item',
      label: listed
        ? 'Auto-suspend allowed for this site'
        : covered
          ? 'Site is in the never-suspend list'
          : 'Never auto-suspend this site',
      // The list syncs to other devices: incognito sites never go in it.
      disabled: host === null || covered || c.target.incognito,
      onselect: () => {
        if (host !== null && !c.target.incognito) c.onWhitelist(host, !listed);
      },
    },
    SEP,
    ...(FIREFOX
      ? [
          ...(c.onSelectAll
            ? [
                {
                  type: 'item' as const,
                  label: 'Select all tabs',
                  disabled: c.allTabs.length <= 1 || c.allTabs.every((tab) => selected.has(tab.id)),
                  onselect: () => c.onSelectAll?.(),
                },
              ]
            : []),
          {
            type: 'item' as const,
            label: 'Reopen closed tab',
            disabled: c.target.incognito,
            onselect: () => {
              if (!c.target.incognito) {
                c.send({ type: 'reopenClosedTab', windowId: c.target.windowId });
              }
            },
          },
          SEP,
        ]
      : []),
    {
      type: 'item',
      label: `Close${plural}`,
      danger: true,
      onselect: () => c.send({ type: 'close', tabIds: ids }),
    },
    {
      type: 'item',
      label: 'Close other tabs',
      disabled: c.allTabs.length < 2,
      onselect: () => c.send({ type: 'closeOthers', tabId: c.target.id }),
    },
    {
      type: 'item',
      label: 'Close tabs above',
      disabled: c.allTabs.find((t) => !t.pinned)?.id === c.target.id,
      onselect: () => c.send({ type: 'closeAbove', tabId: c.target.id }),
    },
    {
      type: 'item',
      label: 'Close tabs below',
      disabled: last === undefined || last.id === c.target.id,
      onselect: () => c.send({ type: 'closeBelow', tabId: c.target.id }),
    },
    ...(FIREFOX
      ? [
          {
            type: 'item' as const,
            label: 'Close duplicate tabs',
            disabled: c.allTabs.length < 2,
            onselect: () => c.send({ type: 'closeTabDuplicates', tabIds: ids }),
          },
        ]
      : []),
  );
  return items;
}

export interface GroupMenuContext {
  group: GroupInfo;
  tabs: readonly TabInfo[];
  send: (msg: PanelMessage) => void;
  onRename: () => void;
}

const SORT_KEYS: { by: SortKey; label: string }[] = [
  { by: 'site', label: 'By website' },
  { by: 'title', label: 'By title' },
  { by: 'recent', label: 'By last used' },
];

function sortMenu(
  label: string,
  windowId: number,
  groupId: number | null,
  send: (m: PanelMessage) => void,
): MenuItem {
  return {
    type: 'submenu',
    label,
    items: SORT_KEYS.map(({ by, label: l }) => ({
      type: 'item' as const,
      label: l,
      onselect: () => send({ type: 'sortTabs', windowId, groupId, by }),
    })),
  };
}

export function groupMenu(c: GroupMenuContext): MenuItem[] {
  const ids = c.tabs.filter((t) => t.groupId === c.group.id).map((t) => t.id);
  const suspendable = c.tabs
    .filter((t) => t.groupId === c.group.id && !t.discarded)
    .map((t) => t.id);
  const lastId = ids[ids.length - 1] ?? null;
  return [
    { type: 'item', label: 'Rename', onselect: c.onRename },
    sortMenu('Sort group', c.group.windowId, c.group.id, c.send),
    {
      type: 'colors',
      label: 'Colour',
      value: c.group.color,
      onpick: (color) => c.send({ type: 'updateGroup', groupId: c.group.id, color }),
    },
    {
      type: 'item',
      label: c.group.collapsed ? 'Expand' : 'Collapse',
      onselect: () =>
        c.send({ type: 'updateGroup', groupId: c.group.id, collapsed: !c.group.collapsed }),
    },
    {
      type: 'item',
      label: 'New tab in group',
      onselect: () => c.send({ type: 'newTab', windowId: c.group.windowId, afterTabId: lastId }),
    },
    {
      type: 'item',
      label: 'Ungroup',
      disabled: ids.length === 0,
      onselect: () => c.send({ type: 'ungroup', tabIds: ids }),
    },
    {
      type: 'item',
      label: 'Suspend all',
      disabled: suspendable.length === 0,
      onselect: () => c.send({ type: 'discard', tabIds: suspendable }),
    },
    SEP,
    {
      type: 'item',
      label: 'Close group',
      danger: true,
      onselect: () => c.send({ type: 'closeGroup', groupId: c.group.id }),
    },
  ];
}

export interface WindowMenuContext {
  info: WindowInfo;
  /** Every tab of the window. */
  tabs: readonly TabInfo[];
  send: (msg: PanelMessage) => void;
  /** Opens the inline name field on the header. */
  onRename: () => void;
  layout?: WindowLayout;
  themes: readonly { id: string; name: string }[];
}

export function windowMenu(c: WindowMenuContext): MenuItem[] {
  const ids = c.tabs.map((t) => t.id);
  const target = c.tabs.find((t) => t.active) ?? c.tabs[0];
  const closeAll = (): void => c.send({ type: 'close', tabIds: ids });
  return [
    { type: 'item', label: 'Rename', onselect: c.onRename },
    {
      type: 'submenu',
      label: 'Theme',
      items: [{ id: null, name: 'Same as everywhere' }, ...c.themes].map((t) => ({
        type: 'item' as const,
        label: t.name,
        checked: (c.layout?.themeId ?? null) === t.id,
        onselect: () => c.send({ type: 'setWindowLook', windowId: c.info.id, themeId: t.id }),
      })),
    },
    {
      type: 'submenu',
      label: 'Icon',
      items: [null, ...FOLDER_ICONS].map((icon) => ({
        type: 'item' as const,
        label: icon === null ? 'Default' : capitalize(icon),
        ...(icon ? { icon } : {}),
        checked: (c.layout?.icon ?? null) === icon,
        onselect: () => c.send({ type: 'setWindowLook', windowId: c.info.id, icon }),
      })),
    },
    {
      type: 'item',
      label: 'Group tabs by website',
      onselect: () => c.send({ type: 'autoGroup', windowId: c.info.id }),
    },
    {
      type: 'submenu',
      label: 'Density',
      items: (
        [
          [null, 'Same as everywhere'],
          ['compact', 'Compact'],
          ['comfortable', 'Comfortable'],
        ] as const
      ).map(([density, label]) => ({
        type: 'item' as const,
        label,
        checked: (c.layout?.density ?? null) === density,
        onselect: () => c.send({ type: 'setWindowLook', windowId: c.info.id, density }),
      })),
    },
    {
      type: 'submenu',
      label: 'Accent colour',
      items: [null, ...GROUP_COLORS].map((accent) => ({
        type: 'item' as const,
        label: accent === null ? 'Same as everywhere' : capitalize(accent),
        ...(accent ? { dot: `var(--g-${accent})` } : {}),
        checked: (c.layout?.accent ?? null) === accent,
        onselect: () => c.send({ type: 'setWindowLook', windowId: c.info.id, accent }),
      })),
    },
    sortMenu('Sort tabs', c.info.id, null, c.send),
    {
      type: 'item',
      label: 'Close duplicate tabs',
      onselect: () => c.send({ type: 'closeDuplicates', windowId: c.info.id }),
    },
    {
      type: 'item',
      label: 'Switch to window',
      disabled: target === undefined,
      onselect: () => {
        if (target) c.send({ type: 'activate', tabId: target.id });
      },
    },
    {
      type: 'item',
      label: 'New tab in window',
      onselect: () => c.send({ type: 'newTab', windowId: c.info.id, afterTabId: null }),
    },
    SEP,
    // Closing many tabs at once can't be undone with one click, so ask first (inside a
    // submenu, which needs no extra menu machinery).
    ids.length > 1
      ? {
          type: 'submenu',
          label: 'Close window…',
          items: [
            {
              type: 'item',
              label: `Confirm: close ${ids.length} tabs`,
              danger: true,
              onselect: closeAll,
            },
          ],
        }
      : {
          type: 'item',
          label: 'Close window',
          danger: true,
          disabled: ids.length === 0,
          onselect: closeAll,
        },
  ];
}

/**
 * Whether a pinned tab has left its home page. The hash is ignored: single-page apps
 * (mail, chat) rewrite it constantly without the user going anywhere. An empty URL is a
 * tab that hasn't committed yet, not one that navigated away. A new-tab home is not a
 * page to return to (reconcile replaces it, and Firefox refuses to navigate there).
 */
export function awayFromHome(url: string, homeUrl: string): boolean {
  if (!url || isNewTabUrl(homeUrl)) return false;
  const strip = (u: string): string => u.split('#', 1)[0] ?? u;
  return strip(url) !== strip(homeUrl);
}

export interface EssentialMenuContext {
  item: PinItem;
  /** The live tab, or null while the item is dormant. */
  tab: TabInfo | null;
  windowId: number;
  /** Root nodes of the window's pinned tree: "Remove from Staples" lands after them. */
  pinnedCount: number;
  send: (msg: PanelMessage) => void;
}

/**
 * The entries Staples and pinned rows share: both are launchers with a home URL, and
 * closing either only suspends it.
 */
function launcherItems(c: {
  item: PinItem;
  tab: TabInfo | null;
  windowId: number;
  send: (msg: PanelMessage) => void;
}): MenuItem[] {
  const { item, tab, windowId } = c;
  const itemId = item.id;
  // Mirrors pinSetHome in the worker: the live URL, else where the item was last.
  const current = tab?.url ?? item.lastUrl;
  // A new-tab home can't be returned to, but any real page can still replace it.
  const canSetHome = isNewTabUrl(item.homeUrl)
    ? !!current && !isNewTabUrl(current) && current !== 'about:blank'
    : awayFromHome(current, item.homeUrl);
  return [
    { type: 'item', label: 'Open', onselect: () => c.send({ type: 'pinOpen', windowId, itemId }) },
    {
      type: 'item',
      label: 'Reload',
      disabled: tab === null,
      onselect: () => {
        if (tab) c.send({ type: 'reload', tabIds: [tab.id] });
      },
    },
    {
      type: 'item',
      label: 'Back to home URL',
      // A dormant item reopens at its home URL anyway.
      disabled: tab === null || !awayFromHome(tab.url, item.homeUrl),
      onselect: () => c.send({ type: 'pinHome', windowId, itemId }),
    },
    {
      type: 'item',
      label: 'Set this page as home',
      disabled: !canSetHome,
      onselect: () => c.send({ type: 'pinSetHome', windowId, itemId }),
    },
    SEP,
    {
      type: 'item',
      label: tab?.muted ? 'Unmute' : 'Mute',
      disabled: tab === null,
      onselect: () => {
        if (tab) c.send({ type: 'setMuted', tabIds: [tab.id], muted: !tab.muted });
      },
    },
    {
      type: 'item',
      label: 'Suspend',
      disabled: tab === null || tab.discarded,
      onselect: () => c.send({ type: 'pinClose', windowId, itemIds: [itemId] }),
    },
  ];
}

export function essentialMenu(c: EssentialMenuContext): MenuItem[] {
  const { item, tab, windowId } = c;
  const itemId = item.id;
  return [
    ...launcherItems(c),
    SEP,
    {
      type: 'item',
      label: 'Remove from Staples',
      onselect: () =>
        c.send({
          type: 'pinMove',
          windowId,
          nodeId: itemId,
          toWindowId: windowId,
          dest: { zone: 'pinned', folderId: null, index: c.pinnedCount },
        }),
    },
    {
      type: 'item',
      label: 'Unpin',
      onselect: () => c.send({ type: 'pinRemove', windowId, itemId, mode: 'unpin' }),
    },
    SEP,
    {
      type: 'item',
      label: 'Close tab',
      danger: true,
      // Closing for real (tile and tab); the close button and shortcut only suspend.
      disabled: tab === null,
      onselect: () => c.send({ type: 'pinRemove', windowId, itemId, mode: 'close' }),
    },
  ];
}

export interface PinMenuContext {
  item: PinItem;
  /** The live tab, or null while the item is dormant. */
  tab: TabInfo | null;
  /** Selection when it contains the clicked tab, otherwise just the clicked tab. */
  tabs: readonly TabInfo[];
  windowId: number;
  /** Where the item sits, so "New folder" can take its place. */
  parentId: string | null;
  index: number;
  /** 1 at the pinned root, +1 per enclosing folder. */
  depth: number;
  /** "Add to Staples" appends to the grid. */
  essentialsCount: number;
  send: (msg: PanelMessage) => void;
  /** Called after "New folder" so the UI can open the name field once the folder appears. */
  onNewFolder: () => void;
}

const NEW_FOLDER = 'New folder';

export function pinMenu(c: PinMenuContext): MenuItem[] {
  const { item, tab, windowId } = c;
  const itemId = item.id;
  const closeSelection = FIREFOX && c.tabs.length > 1;
  return [
    ...launcherItems(c),
    SEP,
    {
      type: 'item',
      label: 'Add to Staples',
      onselect: () => {
        if (tab && c.tabs.length > 1) {
          c.send({
            type: 'pinTabs',
            tabIds: c.tabs.map((t) => t.id),
            windowId,
            dest: { zone: 'essentials', index: c.essentialsCount },
          });
          return;
        }
        c.send({
          type: 'pinMove',
          windowId,
          nodeId: itemId,
          toWindowId: windowId,
          dest: { zone: 'essentials', index: c.essentialsCount },
        });
      },
    },
    {
      type: 'item',
      label: 'Group tabs by website',
      onselect: () => c.send({ type: 'autoGroup', windowId }),
    },
    {
      type: 'item',
      label: 'New folder',
      // The folder takes the item's place, one level below its parent: past the depth
      // limit (inside a depth-3 folder) there is no room for another folder.
      disabled: c.depth > MAX_FOLDER_DEPTH,
      onselect: () => {
        c.onNewFolder();
        c.send({
          type: 'folderCreate',
          windowId,
          name: NEW_FOLDER,
          dest: { zone: 'pinned', folderId: c.parentId, index: c.index },
          itemIds: [itemId],
        });
      },
    },
    {
      type: 'item',
      label: 'Unpin',
      onselect: () => c.send({ type: 'pinRemove', windowId, itemId, mode: 'unpin' }),
    },
    SEP,
    {
      type: 'item',
      label: closeSelection ? `Close tabs (${c.tabs.length})` : 'Close tab',
      danger: true,
      disabled: tab === null,
      onselect: () => {
        if (closeSelection) c.send({ type: 'pinCloseSelection', tabIds: c.tabs.map((t) => t.id) });
        else c.send({ type: 'pinRemove', windowId, itemId, mode: 'close' });
      },
    },
  ];
}

export interface FolderMenuContext {
  folder: PinFolder;
  /** 1 at the pinned root, +1 per enclosing folder. */
  depth: number;
  windowId: number;
  send: (msg: PanelMessage) => void;
  onRename: () => void;
  onNewFolder: () => void;
}

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function folderMenu(c: FolderMenuContext): MenuItem[] {
  const { folder, windowId } = c;
  const folderId = folder.id;
  return [
    {
      type: 'item',
      label: 'New tab in folder',
      onselect: () => {
        // The new tile would be hidden in a collapsed folder.
        if (folder.collapsed)
          c.send({ type: 'folderUpdate', windowId, folderId, collapsed: false });
        c.send({ type: 'folderNewTab', windowId, folderId });
      },
    },
    SEP,
    { type: 'item', label: 'Rename', onselect: c.onRename },
    {
      type: 'submenu',
      label: 'Change icon',
      items: FOLDER_ICONS.map<MenuItem>((icon) => ({
        type: 'item',
        label: capitalize(icon),
        icon,
        onselect: () => c.send({ type: 'folderUpdate', windowId, folderId, icon }),
      })),
    },
    {
      type: 'item',
      label: 'New subfolder',
      disabled: c.depth >= MAX_FOLDER_DEPTH,
      onselect: () => {
        // Inside a collapsed folder the new one would be hidden, and so would its name field.
        if (folder.collapsed)
          c.send({ type: 'folderUpdate', windowId, folderId, collapsed: false });
        c.onNewFolder();
        c.send({
          type: 'folderCreate',
          windowId,
          name: NEW_FOLDER,
          dest: { zone: 'pinned', folderId, index: folder.children.length },
          itemIds: [],
        });
      },
    },
    SEP,
    {
      type: 'item',
      label: 'Suspend all',
      onselect: () => c.send({ type: 'folderSuspend', windowId, folderId }),
    },
    SEP,
    // Deleting can close tabs, so the choice is a step of its own (like "Close window…").
    {
      type: 'submenu',
      label: 'Delete…',
      items: [
        {
          type: 'item',
          label: 'Keep tabs as pinned',
          onselect: () => c.send({ type: 'folderDelete', windowId, folderId, keepTabs: true }),
        },
        {
          type: 'item',
          label: 'Close tabs',
          danger: true,
          onselect: () => c.send({ type: 'folderDelete', windowId, folderId, keepTabs: false }),
        },
      ],
    },
  ];
}

export interface DividerMenuContext {
  windowId: number;
  /** Root nodes of the pinned tree: "New folder" lands after them. */
  pinnedCount: number;
  clearable: number;
  /** Clear is offered on the panel's own window only. */
  showClear: boolean;
  send: (msg: PanelMessage) => void;
  onNewFolder: () => void;
}

export function dividerMenu(c: DividerMenuContext): MenuItem[] {
  const items: MenuItem[] = [
    {
      type: 'item',
      label: 'Group tabs by website',
      onselect: () => c.send({ type: 'autoGroup', windowId: c.windowId }),
    },
    {
      type: 'item',
      label: 'New folder',
      onselect: () => {
        c.onNewFolder();
        c.send({
          type: 'folderCreate',
          windowId: c.windowId,
          name: NEW_FOLDER,
          dest: { zone: 'pinned', folderId: null, index: c.pinnedCount },
          itemIds: [],
        });
      },
    },
  ];
  if (c.showClear) {
    items.push(SEP, {
      type: 'item',
      label:
        c.clearable > 0
          ? `Clear ${c.clearable} ${c.clearable === 1 ? 'tab' : 'tabs'}`
          : 'Clear tabs',
      disabled: c.clearable === 0,
      onselect: () => c.send({ type: 'clearTabs', windowId: c.windowId }),
    });
  }
  return items;
}

export interface TilesMenuContext {
  windowId: number;
  tiles: readonly { item: PinItem; tab: TabInfo | null }[];
  send: (msg: PanelMessage) => void;
}

/** Keyboard route to another window's mini Staples: one entry per tile. */
export function tilesMenu(c: TilesMenuContext): MenuItem[] {
  return c.tiles.map(({ item, tab }) => ({
    type: 'item',
    label: `Open ${tab?.title || item.title || item.homeUrl}`,
    onselect: () => c.send({ type: 'pinOpen', windowId: c.windowId, itemId: item.id }),
  }));
}
