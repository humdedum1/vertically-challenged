import { type Browser, browser } from 'wxt/browser';
import { EXTENSION_SCHEME, FIREFOX } from '../shared/browser-urls';
import type { MoveTarget, PanelMessage, PinMessage } from '../shared/protocol';
import { saveSummary } from '../shared/sessions';
import type { GroupColor, GroupInfo, TabInfo } from '../shared/types';
import { planGroupMove, planMoves } from './move-plan';
import { rejectPrivateSessionRestore } from './relay';
import type { SessionLayouts } from './sessions';
import { deleteSession, renameSession, restoreSession, saveSession } from './sessions';
import { deleteSnoozed, snoozeTabs, wakeNow } from './snooze';
import {
  duplicateTabIds,
  edgeMoveSteps,
  isBookmarkableUrl,
  isMissingTabError,
  sortMoves,
} from './tab-tools';

export interface CommandDeps {
  /** Store contents for windows, in strip order. */
  windows(scope: 'window' | 'all', windowId: number): { tabs: TabInfo[]; groups: GroupInfo[] }[];
  tab(tabId: number): TabInfo | undefined;
  restoreDiscarded(): Promise<boolean>;
  newTabUrl(): Promise<string>;
  /** Layouts to save into and rebuild from sessions; absent in tests that don't need them. */
  layouts?: SessionLayouts & { loaded: Promise<void> };
  /** The Chrome calls the pin commands make; injected so they run in unit tests. */
  chrome: ChromeApi;
}

export interface ChromeApi {
  tabs: {
    query(q: { windowId: number }): Promise<{ id?: number; pinned: boolean; active: boolean }[]>;
    update(id: number, p: { active?: boolean; pinned?: boolean; url?: string }): Promise<unknown>;
    move(id: number, p: { windowId: number; index: number }): Promise<unknown>;
    discard(id: number): Promise<unknown>;
    remove(ids: number[]): Promise<void>;
  };
  windows: {
    create(p: { focused: boolean }): Promise<{ id?: number } | undefined>;
    update(id: number, p: { focused: boolean }): Promise<unknown>;
  };
}

const groupingWindows = new Set<number>();

type Ids = [number, ...number[]];
/** The protocol rejects empty id lists; this narrows to the tuple Chrome's typings want. */
const ids = (list: number[]): Ids | null => (list.length ? (list as Ids) : null);

/**
 * Executes panel commands. State is never updated here: every effect flows back through
 * the regular chrome.tabs / tabGroups events, so there is exactly one path into the store.
 * Live order is re-queried rather than taken from the store, which may be a flush behind.
 */
export async function runCommand(
  msg: Exclude<PanelMessage, { type: 'subscribe' } | PinMessage>,
  deps: CommandDeps,
): Promise<string | undefined> {
  switch (msg.type) {
    case 'activate': {
      const tab = await browser.tabs.update(msg.tabId, { active: true });
      // In the multi-window view the tab may live in another window; bring it forward.
      if (tab) await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
      // Activating a tab inside a collapsed group would leave it hidden in the strip.
      if (tab && tab.groupId !== -1) {
        await browser.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
      }
      return;
    }
    case 'reload':
      await Promise.all(msg.tabIds.map(reloadTab));
      return;
    case 'close':
      await closeTabs(msg.tabIds);
      return;
    case 'closeOthers': {
      const ids = await windowTabs(msg.tabId, (t) => !t.pinned && t.id !== msg.tabId);
      if (ids.length) await closeTabs(ids);
      return;
    }
    case 'closeBelow': {
      const self = await browser.tabs.get(msg.tabId);
      const ids = await windowTabs(msg.tabId, (t) => !t.pinned && t.index > self.index);
      if (ids.length) await closeTabs(ids);
      return;
    }
    case 'closeAbove': {
      const self = await browser.tabs.get(msg.tabId);
      const ids = await windowTabs(msg.tabId, (t) => !t.pinned && t.index < self.index);
      if (ids.length) await closeTabs(ids);
      return;
    }
    case 'closeDuplicates': {
      const ids = duplicateTabIds(await browser.tabs.query({ windowId: msg.windowId }));
      if (ids.length) await closeTabs(ids);
      return ids.length
        ? `Closed ${ids.length} duplicate ${ids.length === 1 ? 'tab' : 'tabs'}`
        : 'No duplicate tabs';
    }
    case 'closeTabDuplicates': {
      const resolved = (
        await Promise.all(
          msg.tabIds.map((id) =>
            browser.tabs.get(id).catch((err: unknown) => {
              if (isMissingTabError(err)) return null;
              throw err;
            }),
          ),
        )
      ).filter((t): t is Browser.tabs.Tab => t !== null && t.id !== undefined);
      const byWindow = new Map<number, number[]>();
      for (const t of resolved) {
        const list = byWindow.get(t.windowId) ?? [];
        list.push(t.id as number);
        byWindow.set(t.windowId, list);
      }
      const selectedAll = new Set(msg.tabIds);
      const toClose: number[] = [];
      for (const [windowId, selectedIds] of byWindow) {
        const tabs = await browser.tabs.query({ windowId });
        toClose.push(...duplicateTabIds(tabs, selectedIds).filter((id) => !selectedAll.has(id)));
      }
      if (toClose.length) await closeTabs(toClose);
      return toClose.length
        ? `Closed ${toClose.length} duplicate ${toClose.length === 1 ? 'tab' : 'tabs'}`
        : 'No duplicate tabs';
    }
    case 'sortTabs': {
      const tabs = await browser.tabs.query({ windowId: msg.windowId });
      const moves = sortMoves(tabs, msg.by, msg.groupId ?? undefined);
      // In order: each move's index assumes the previous ones were applied.
      for (const m of moves) await browser.tabs.move(m.id, { index: m.index });
      return;
    }
    case 'duplicate':
      await browser.tabs.duplicate(msg.tabId);
      return;
    case 'bookmarkTabs': {
      const resolved = (
        await Promise.all(
          msg.tabIds.map((id) =>
            browser.tabs.get(id).catch((err: unknown) => {
              if (isMissingTabError(err)) return null;
              throw err;
            }),
          ),
        )
      ).filter((t): t is Browser.tabs.Tab => t !== null);
      if (resolved.some((t) => t.incognito)) return;
      const targets = resolved.filter((t) => isBookmarkableUrl(t.pendingUrl || t.url));
      if (targets.length === 0) return 'No bookmarkable tabs';
      for (const t of targets) {
        const url = (t.pendingUrl || t.url) as string;
        await browser.bookmarks.create({ title: t.title || url, url });
      }
      return targets.length === 1 ? 'Bookmarked tab' : `Bookmarked ${targets.length} tabs`;
    }
    case 'moveToEdge': {
      const resolved = (
        await Promise.all(
          msg.tabIds.map((id) =>
            browser.tabs.get(id).catch((err: unknown) => {
              if (isMissingTabError(err)) return null;
              throw err;
            }),
          ),
        )
      ).filter((t): t is Browser.tabs.Tab => t !== null && t.id !== undefined);
      const byWindow = new Map<number, number[]>();
      for (const t of resolved) {
        const list = byWindow.get(t.windowId) ?? [];
        list.push(t.id as number);
        byWindow.set(t.windowId, list);
      }
      for (const [windowId, selectedIds] of byWindow) {
        const tabs = await browser.tabs.query({ windowId });
        // This moves tabs within the native strip. Managed pins keep their saved layout order.
        for (const m of edgeMoveSteps(tabs, selectedIds, msg.edge)) {
          await browser.tabs.move(m.id, { index: m.index });
        }
      }
      return;
    }
    case 'reopenClosedTab': {
      // Firefox restores a closed tab by session ID into its original window.
      if (!FIREFOX) return;
      const win = await browser.windows.get(msg.windowId);
      if (win.incognito) return;
      const recent = await browser.sessions.getRecentlyClosed();
      const entry = recent.find(
        ({ tab }) => tab?.sessionId && tab.windowId === msg.windowId && !tab.incognito,
      );
      if (!entry?.tab?.sessionId) return 'No recently closed tab in this window';
      const restored = await browser.sessions.restore(entry.tab.sessionId);
      await rejectPrivateSessionRestore(restored);
      return;
    }
    case 'setPinned':
      await setPinned(msg.tabIds, msg.pinned);
      return;
    case 'setMuted':
      await Promise.all(msg.tabIds.map((id) => browser.tabs.update(id, { muted: msg.muted })));
      return;
    case 'newTab': {
      const url = await deps.newTabUrl();
      const destination = url ? { url } : {};
      if (msg.afterTabId === null) {
        const tabs = await browser.tabs.query({ windowId: msg.windowId });
        await browser.tabs.create({ windowId: msg.windowId, index: tabs.length, ...destination });
        return;
      }
      const after = await browser.tabs.get(msg.afterTabId);
      const tab = await browser.tabs.create({
        windowId: after.windowId,
        index: after.index + 1,
        ...destination,
      });
      // Matches Chrome's "New tab to the right", which stays in the neighbour's group.
      if (tab.id !== undefined && after.groupId !== -1 && !after.pinned) {
        await browser.tabs.group({ groupId: after.groupId, tabIds: [tab.id] });
      }
      return;
    }
    case 'nestTab': {
      const moving = await browser.tabs.get(msg.tabId);
      const parent = await browser.tabs.get(msg.parentTabId);
      if (
        moving.id === parent.id ||
        moving.pinned ||
        parent.pinned ||
        moving.incognito !== parent.incognito ||
        parent.url?.startsWith(EXTENSION_SCHEME)
      )
        return;
      const tabs = (await browser.tabs.query({ windowId: parent.windowId })).sort(
        (a, b) => a.index - b.index,
      );
      const seen = new Set([moving.id]);
      let ancestor: typeof parent | undefined = parent;
      while (ancestor) {
        if (seen.has(ancestor.id)) return;
        seen.add(ancestor.id);
        ancestor = tabs.find((t) => t.id === ancestor?.openerTabId);
      }
      if (moving.openerTabId === parent.id && moving.index === parent.index + 1) return;
      const beforeTabId = tabs.slice(parent.index + 1).find((t) => t.id !== moving.id)?.id ?? null;
      // A real move clears children's openers; an adjacent drop otherwise makes no move.
      if (
        moving.windowId === parent.windowId &&
        moving.index === parent.index + 1 &&
        beforeTabId === tabs[moving.index + 1]?.id &&
        tabs.some((t) => t.openerTabId === moving.id)
      )
        await browser.tabs.move(msg.tabId, { index: parent.index });
      await moveTabs([msg.tabId], {
        windowId: parent.windowId,
        beforeTabId,
        groupId: moving.windowId === parent.windowId ? parent.groupId : -1,
        pinned: false,
      });
      if (moving.windowId !== parent.windowId && parent.groupId !== -1)
        await browser.tabs.group({ groupId: parent.groupId, tabIds: [msg.tabId] });
      await browser.tabs.update(msg.tabId, { openerTabId: msg.parentTabId });
      return;
    }
    case 'move':
      await moveTabs(msg.tabIds, msg.target);
      return;
    case 'moveGroup': {
      const tabs = await browser.tabs.query({ windowId: msg.windowId });
      const order = sortedIds(tabs);
      const inGroup = tabs.filter((t) => t.groupId === msg.groupId).map((t) => t.id as number);
      const index = planGroupMove(order, inGroup, msg.beforeTabId);
      await browser.tabGroups.move(msg.groupId, { windowId: msg.windowId, index });
      return;
    }
    case 'group': {
      const tabIds = ids(msg.tabIds);
      if (!tabIds) return;
      const first = await browser.tabs.get(tabIds[0]);
      // Pinned tabs can't be grouped; Chrome rejects the whole call if any are included.
      await unpinAll(tabIds);
      const groupId =
        msg.groupId === null
          ? await browser.tabs.group({ tabIds, createProperties: { windowId: first.windowId } })
          : await browser.tabs.group({ tabIds, groupId: msg.groupId });
      const props: { title?: string; color?: GroupColor } = {};
      if (msg.title !== undefined) props.title = msg.title;
      if (msg.color !== undefined) props.color = msg.color;
      if (Object.keys(props).length) await browser.tabGroups.update(groupId, props);
      return;
    }
    case 'autoGroup': {
      if (groupingWindows.has(msg.windowId)) return 'Website grouping is already running';
      groupingWindows.add(msg.windowId);
      try {
        const tabs = await browser.tabs.query({ windowId: msg.windowId });
        const sites = new Map<string, number[]>();
        for (const tab of tabs) {
          if (tab.id === undefined || tab.pinned || tab.groupId !== -1) continue;
          let url: URL;
          try {
            url = new URL(tab.pendingUrl || tab.url || '');
          } catch {
            continue;
          }
          if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
          const host = url.hostname.replace(/^www\./, '');
          const list = sites.get(host) ?? [];
          list.push(tab.id);
          sites.set(host, list);
        }
        let grouped = 0;
        let count = 0;
        for (const [title, list] of sites) {
          if (list.length < 2) continue;
          const groupId = await browser.tabs.group({
            tabIds: list as Ids,
            createProperties: { windowId: msg.windowId },
          });
          await browser.tabGroups.update(groupId, { title });
          grouped += list.length;
          count++;
        }
        return count
          ? `Grouped ${grouped} tabs into ${count} website ${count === 1 ? 'group' : 'groups'}`
          : 'No ungrouped websites with multiple tabs';
      } finally {
        groupingWindows.delete(msg.windowId);
      }
    }
    case 'ungroup': {
      const tabIds = ids(msg.tabIds);
      if (tabIds) await browser.tabs.ungroup(tabIds);
      return;
    }
    case 'updateGroup': {
      const { groupId, type: _t, ...props } = msg;
      await browser.tabGroups.update(groupId, props);
      return;
    }
    case 'closeGroup': {
      const tabs = await browser.tabs.query({ groupId: msg.groupId });
      const ids = tabs.map((t) => t.id).filter((id): id is number => id !== undefined);
      if (ids.length) await closeTabs(ids);
      return;
    }
    case 'discard':
      await discardTabs(msg.tabIds.map((id) => deps.tab(id)).filter((t): t is TabInfo => !!t));
      return;
    case 'snooze':
      await snoozeTabs(
        msg.tabIds.map((id) => deps.tab(id)).filter((t): t is TabInfo => !!t),
        msg.wakeAt,
      );
      return;
    case 'wakeSnoozed':
      await wakeNow(msg.id);
      return;
    case 'deleteSnoozed':
      await deleteSnoozed(msg.id);
      return;
    case 'discardOthers': {
      const self = deps.tab(msg.tabId);
      if (!self) return;
      const [win] = deps.windows('window', self.windowId);
      await discardTabs((win?.tabs ?? []).filter((t) => t.id !== msg.tabId));
      return;
    }
    case 'moveToNewWindow': {
      const [first, ...rest] = msg.tabIds;
      if (first === undefined) return;
      const win = await browser.windows.create({ tabId: first, focused: true });
      if (win?.id !== undefined && rest.length) {
        await browser.tabs.move(rest as [number, ...number[]], { windowId: win.id, index: -1 });
      }
      return;
    }
    case 'saveSession': {
      await deps.layouts?.loaded;
      const wins = deps.windows(msg.scope, msg.windowId).map((w) => {
        const id = w.tabs[0]?.windowId;
        return id === undefined || !deps.layouts ? w : { ...w, layout: deps.layouts.layoutOf(id) };
      });
      const { count, skipped } = await saveSession(msg.name, wins);
      return saveSummary(msg.name, count, skipped);
    }
    case 'renameSession':
      await renameSession(msg.id, msg.name);
      return;
    case 'deleteSession':
      await deleteSession(msg.id);
      return;
    case 'restoreSession':
      await deps.layouts?.loaded;
      return restoreSession(
        msg.id,
        msg.target,
        msg.windowId,
        await deps.restoreDiscarded(),
        deps.layouts,
      );
  }
}

/** Choose a loaded survivor before Chrome can activate an unloaded neighbour. */
export async function closeTabs(
  tabIds: number[],
  selection?: { incognito: boolean; remove(tab: Browser.tabs.Tab): Promise<void> },
): Promise<string | undefined> {
  const closing = new Set(tabIds);
  const getSelectedTab = (id: number) =>
    browser.tabs.get(id).catch((err: unknown) => {
      if (isMissingTabError(err)) return null;
      throw err;
    });
  const focusSurvivor = async (windowId: number) => {
    const windowTabs = await browser.tabs.query({ windowId }).catch((err: unknown) => {
      if (selection && err instanceof Error && err.message === `Invalid window ID: ${windowId}`)
        return [];
      throw err;
    });
    if (!windowTabs.some((t) => t.active && t.id !== undefined && closing.has(t.id))) return;
    const survivors = windowTabs
      .filter(
        (t) => t.id !== undefined && !closing.has(t.id) && !t.discarded && t.status !== 'unloaded',
      )
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    for (const next of survivors) {
      if (next.id === undefined) continue;
      try {
        await browser.tabs.update(next.id, { active: true });
        return;
      } catch (err) {
        if (!selection || !isMissingTabError(err)) throw err;
      }
    }
  };
  if (selection) {
    const tabs = await Promise.all([...closing].map(getSelectedTab));
    if (tabs.some((tab) => tab && tab.incognito !== selection.incognito)) {
      throw new Error("Can't close a selection across normal and incognito windows");
    }
    let refused = false;
    // A separate remove call per tab keeps a later prompt from obscuring an earlier Stay.
    for (const id of closing) {
      const tab = await getSelectedTab(id);
      if (!tab || tab.incognito !== selection.incognito) continue;
      if (tab.active) await focusSurvivor(tab.windowId);
      try {
        await selection.remove(tab);
        // Firefox can fulfill the remove request even when the user chooses Stay.
        if (await getSelectedTab(id)) refused = true;
      } catch {
        refused = true;
      }
    }
    return refused ? 'Some tabs could not be closed.' : undefined;
  }
  const tabs = await Promise.all(tabIds.map((id) => browser.tabs.get(id)));
  for (const windowId of new Set(tabs.map((t) => t.windowId))) await focusSurvivor(windowId);
  await browser.tabs.remove(tabIds);
}

/** An accepted API call can be a silent no-op; allow one retry only if no load was reported. */
async function reloadTab(tabId: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let markStarted!: (started: boolean) => void;
  const started = new Promise<boolean>((resolve) => {
    markStarted = resolve;
  });
  const onUpdated = (id: number, change: { status?: string }): void => {
    if (id === tabId && (change.status === 'loading' || change.status === 'complete')) {
      markStarted(true);
    }
  };
  browser.tabs.onUpdated.addListener(onUpdated);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      });
      const observed = await Promise.race([
        started,
        browser.tabs.reload(tabId).then(() => started),
        timeout,
      ]);
      clearTimeout(timer);
      if (observed) return;
    }
    throw new Error('The browser did not report a reload after two attempts. Try F5 in the tab.');
  } finally {
    clearTimeout(timer);
    browser.tabs.onUpdated.removeListener(onUpdated);
  }
}

/** Switch away before discarding; never select another tab in the suspension batch. */
async function discardTabs(tabs: readonly TabInfo[]): Promise<void> {
  const targets = tabs.filter((t) => !t.discarded);
  const ids = new Set(targets.map((t) => t.id));
  for (const windowId of new Set(targets.map((t) => t.windowId))) {
    const live = await browser.tabs.query({ windowId });
    if (!live.some((t) => t.active && t.id !== undefined && ids.has(t.id))) continue;
    const next = live
      .filter((t) => t.id !== undefined && !ids.has(t.id))
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
    if (next?.id !== undefined) await browser.tabs.update(next.id, { active: true });
    else await browser.tabs.create({ windowId, active: true });
  }
  await Promise.all(targets.map((t) => browser.tabs.discard(t.id).catch(() => {})));
}

/**
 * Sequential on purpose: Chrome moves each newly (un)pinned tab to the pinned-zone
 * boundary, so parallel updates would leave them in completion order.
 */
async function setPinned(tabIds: number[], pinned: boolean): Promise<void> {
  for (const id of tabIds) await browser.tabs.update(id, { pinned });
}

async function unpinAll(tabIds: number[]): Promise<void> {
  const tabs = await Promise.all(tabIds.map((id) => browser.tabs.get(id)));
  await setPinned(
    tabs.filter((t) => t.pinned).map((t) => t.id as number),
    false,
  );
}

function sortedIds(tabs: { id?: number; index: number }[]): number[] {
  return [...tabs]
    .sort((a, b) => a.index - b.index)
    .map((t) => t.id)
    .filter((id): id is number => id !== undefined);
}

async function windowTabs(
  tabId: number,
  pick: (t: { id?: number; pinned: boolean; index: number }) => boolean,
): Promise<number[]> {
  const self = await browser.tabs.get(tabId);
  const tabs = await browser.tabs.query({ windowId: self.windowId });
  return tabs.filter(pick).map((t) => t.id as number);
}

/**
 * Order matters: pin state first (Chrome confines pinned tabs to the front), then group
 * membership, then the exact position. Chrome adjusts membership when a tab lands on a
 * group boundary, so membership is checked once more at the end and corrected.
 */
async function moveTabs(tabIds: number[], target: MoveTarget): Promise<void> {
  if (target.pinned !== null) await setPinned(tabIds, target.pinned);
  const all = ids(tabIds);
  if (!all) return;
  const wantGroup = target.pinned === true ? -1 : target.groupId;
  // Ungrouping tabs that aren't grouped is a no-op error; ignore it.
  if (wantGroup === -1) await browser.tabs.ungroup(all).catch(() => {});
  else if (wantGroup !== null) await browser.tabs.group({ groupId: wantGroup, tabIds: all });

  const order = sortedIds(await browser.tabs.query({ windowId: target.windowId }));
  for (const m of planMoves(order, tabIds, target.beforeTabId)) {
    await browser.tabs.move(m.tabId, { windowId: target.windowId, index: m.index });
  }

  if (wantGroup === null) return;
  const after = await Promise.all(tabIds.map((id) => browser.tabs.get(id)));
  const wrong = ids(after.filter((t) => t.groupId !== wantGroup).map((t) => t.id as number));
  if (!wrong) return;
  if (wantGroup === -1) await browser.tabs.ungroup(wrong);
  else await browser.tabs.group({ groupId: wantGroup, tabIds: wrong });
}
