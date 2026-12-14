import { type Browser, browser } from 'wxt/browser';
import { makeTarget } from '../backup/make-target';
import { migrateSettings } from '../settings/migrate';
import { saveSettings } from '../settings/save';
import type { TabRule } from '../settings/schema';
import { EXTENSION_SCHEME, isNewTabUrl } from '../shared/browser-urls';
import { hostOf } from '../shared/host-pattern';
import { parseImport } from '../shared/import-tabs';
import {
  isPinMessage,
  isSyncMessage,
  PANEL_PORT_NAME,
  parsePanelMessage,
  type WorkerMessage,
} from '../shared/protocol';
import { parseSessions, SESSIONS_KEY } from '../shared/sessions';
import { rememberIcons, SITE_ICONS_KEY, type SiteIcons } from '../shared/site-icons';
import { POPUP_TOKEN_KEY, type Surface } from '../shared/surface';
import { DEVICE_KEY } from '../shared/sync-store';
import type { GroupInfo, TabInfo, WindowInfo } from '../shared/types';
import { parseCustomThemes } from '../themes/custom-themes';
import { downloadsTarget } from './backup/downloads';
import {
  BACKUP_ALARM,
  CONFIG_KEY as BACKUP_CONFIG_KEY,
  STATUS_KEY as BACKUP_STATUS_KEY,
  type BackupConfig,
  backupHealth,
  intervalMinutes,
  parseConfig,
  parseStatus,
  runBackup,
} from './backup/scheduler';
import { createBatcher } from './batcher';
import { placeChildTab } from './child-tabs';
import { type CommandDeps, runCommand } from './commands';
import { registerContextMenus } from './context-menus';
import { createDisplay, launchAction, POPUP_WINDOW, type TargetTab } from './display';
import { createEventRelay } from './event-relay';
import { createMruCycle } from './mru';
import { runPinCommand } from './pins/commands';
import { PinManager } from './pins/pin-manager';
import { fallbackRepairs, REPAIR_ALARM, ReadRepair, windowGone } from './read-repair';
import { planRelay, rejectPrivateSessionRestore, runRelay } from './relay';
import { addSession, addSessions, listSessions, restoreSessionValue } from './sessions';
import { SNOOZE_ALARM, scheduleSnoozeAlarm, wakeDue } from './snooze';
import { createSuspender } from './suspend/suspender';
import { runSyncCommand, type SyncCommandDeps } from './sync/commands';
import { createSyncPublisher } from './sync/publisher';
import { applyTabRule } from './tab-rules';
import { ChangeSet, type TabOp, TabStore } from './tab-store';
import { toTabInfo as browserTabInfo, toGroupInfo } from './to-tab-info';
import { crossesKind, shouldDeliver, snapshotPlan, visibleWindows } from './visibility';

/**
 * Everything is registered synchronously inside this call: MV3 only delivers the event
 * that woke the worker to listeners added in the first turn of the event loop. It is a
 * function rather than top-level code because WXT imports entrypoints at build time.
 */
interface SidebarAction {
  open(): Promise<void>;
  close(): Promise<void>;
  toggle(): Promise<void>;
}

/** Re-reads a failed flush's windows this many times in a row before giving up. */
const MAX_FLUSH_RETRIES = 3;

export function startBackground(): void {
  // Side panel or in-page popup (Display setting). In side-panel mode Chrome opens the panel
  // from the toolbar button itself; the behaviour persists, and is set again on every wake.
  // Firefox has sidebarAction instead of sidePanel; it acts on the current window.
  const sidebar = import.meta.env.FIREFOX
    ? (browser as unknown as { sidebarAction: SidebarAction }).sidebarAction
    : undefined;
  const panelApi = sidebar
    ? {
        setPanelBehavior: async () => {},
        openSidePanel: () => sidebar.open(),
        closeSidePanel: () => sidebar.close(),
        toggleSidebar: () => sidebar.toggle(),
      }
    : {
        setPanelBehavior: (b: { openPanelOnActionClick: boolean }) =>
          browser.sidePanel.setPanelBehavior(b),
        openSidePanel: (windowId: number) => browser.sidePanel.open({ windowId }),
        closeSidePanel:
          typeof browser.sidePanel.close === 'function'
            ? (windowId: number) => browser.sidePanel.close({ windowId })
            : undefined,
      };
  const display = createDisplay(
    {
      ...panelApi,
      injectToggle: async (tabId) => {
        const [result] = await browser.scripting.executeScript({
          target: { tabId },
          files: ['/popup-toggle.js'],
        });
        // Firefox reports a failed injection in the result instead of rejecting.
        const failed = (result as { error?: unknown } | undefined)?.error;
        if (failed) throw failed;
      },
      createPopupWindow: (url) =>
        browser.windows.create({ url, type: 'popup', focused: true, ...POPUP_WINDOW }),
      removeWindow: (id) => browser.windows.remove(id),
      getURL: (path) => browser.runtime.getURL(path as '/sidepanel.html'),
    },
    (...a) => console.warn(...a),
  );
  // Only fires in popup mode: in side-panel mode Chrome handles the click.
  browser.action.onClicked.addListener((tab) => void display.actionClicked(targetOf(tab)));

  // "Open on launch": a notification whose click is the gesture sidePanel.open needs. The
  // target is in the id, so the click opens synchronously even if the worker slept since.
  browser.runtime.onStartup.addListener(() => void notifyLaunch());
  browser.notifications?.onClicked.addListener((id) => {
    const m = /^vc-launch:(\d+):(\d+):(0|1)$/.exec(id);
    if (!m) return;
    display.open(
      { windowId: Number(m[1]), id: Number(m[2]), incognito: m[3] === '1' },
      { toggle: false, sidebarOpen: false },
    );
    void browser.notifications.clear(id);
  });
  // A launch prompt for a closed window would open nothing: drop it with the window.
  browser.windows.onRemoved.addListener(async (windowId) => {
    if (!browser.notifications) return;
    const prefix = `vc-launch:${windowId}:`;
    for (const id of Object.keys(await browser.notifications.getAll().catch(() => ({}))))
      if (id.startsWith(prefix)) void browser.notifications.clear(id);
  });
  async function notifyLaunch(): Promise<void> {
    const { display: d } = await settingsNow();
    if (!d.openOnLaunch) return;
    const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined) return;
    // The popup and window need no gesture (the popup falls back to a window without activeTab).
    const action = launchAction(d.mode, !!import.meta.env.FIREFOX);
    if (action === 'open')
      return display.open(targetOf(tab), { toggle: false, sidebarOpen: false });
    if (action === 'none' || !browser.notifications) return;
    await browser.notifications.create(
      `vc-launch:${tab.windowId}:${tab.id}:${tab.incognito ? 1 : 0}`,
      {
        type: 'basic',
        iconUrl: browser.runtime.getURL('/icon/128.png'),
        title: 'Vertically Challenged',
        message: 'Click to open your vertical tabs.',
        requireInteraction: true,
      },
    );
  }

  // Firefox: remember each site's icon for bookmarks, history and Staples (shared/site-icons.ts).
  let iconBatch: TabInfo[] = [];
  let iconTimer: ReturnType<typeof setTimeout> | undefined;
  function noteIcons(tabs: TabInfo[]): void {
    if (!import.meta.env.FIREFOX) return;
    iconBatch.push(...tabs);
    if (iconTimer !== undefined) return;
    iconTimer = setTimeout(() => {
      iconTimer = undefined;
      const batch = iconBatch;
      iconBatch = [];
      void (async () => {
        const stored = (await browser.storage.local.get(SITE_ICONS_KEY))[SITE_ICONS_KEY];
        const next = rememberIcons((stored ?? {}) as SiteIcons, batch);
        if (next) await browser.storage.local.set({ [SITE_ICONS_KEY]: next });
      })().catch((err: unknown) => console.debug('[vc] site icons', err));
    }, 3000);
  }
  // Clearing all history also forgets which sites the icons came from.
  if (import.meta.env.FIREFOX)
    browser.history.onVisitRemoved.addListener(({ allHistory }) => {
      if (allHistory) void browser.storage.local.remove(SITE_ICONS_KEY);
    });

  const detachedTabs = new Set<number>();
  const detachedReady = browser.storage.session.get('detachedTabs').then((stored) => {
    if (Array.isArray(stored.detachedTabs))
      for (const id of stored.detachedTabs) if (typeof id === 'number') detachedTabs.add(id);
  });
  const saveDetached = () => browser.storage.session.set({ detachedTabs: [...detachedTabs] });
  const toTabInfo = (tab: Browser.tabs.Tab): TabInfo | null => {
    const info = browserTabInfo(tab);
    if (info && detachedTabs.has(info.id)) delete info.openerTabId;
    return info;
  };
  const store = new TabStore();
  let pending = new ChangeSet();
  // A later event can arrive before the store has applied the earlier batch.
  let applying: ChangeSet | undefined;
  const uncertainOrder = new Set<number>();
  let coherentReads = new Set<number>();
  /** Windows whose startup read dropped a tab (no id, or listed in another window). */
  const incompleteReads = new Set<number>();
  /** Windows whose read failed or came back incomplete; they keep their snapshot (#61). */
  const repair = new ReadRepair({
    session: browser.storage.session,
    alarms: browser.alarms,
    resync: (w) => markResync(w),
    snapshot: (w) => store.snapshot(w).tabs,
  });
  // A held or partial read cannot prove what a closing window contained.
  const closeSnapshot = (id: number) =>
    incompleteReads.has(id) || repair.isHeld(id)
      ? null
      : store.closeSnapshot(id, applying ?? null, pending);
  /**
   * Open panels: the window each one lives in, and whether that window is incognito. A
   * panel sees every window of its own kind; a panel whose kind isn't
   * known yet (null) is sent nothing window-scoped.
   */
  const subs = new Map<
    Browser.runtime.Port,
    { windowId: number; incognito: boolean | null; surface: Surface }
  >();
  /** Whether the window's side panel is open (in-page popups and popup windows don't count). */
  const hasPanel = (windowId: number) =>
    [...subs.values()].some((s) => s.windowId === windowId && s.surface === 'sidebar');
  // Firefox only: the framed popup can't listen to browser events itself, so the background
  // forwards them while a popup is open. Ports counted once, even if they re-subscribe.
  const popupPorts = new Set<Browser.runtime.Port>();
  const eventRelay = import.meta.env.FIREFOX
    ? createEventRelay({
        listen(event, fn) {
          const [ns, ev] = event.split('.') as [string, string];
          // biome-ignore lint/suspicious/noExplicitAny: dynamic dispatch over RELAY_EVENTS
          const target = (browser as any)[ns]?.[ev];
          if (!target) return () => {};
          target.addListener(fn);
          return () => target.removeListener(fn);
        },
        send: (msg) => browser.runtime.sendMessage(msg),
      })
    : undefined;
  /** Set by the "focus search" shortcut when the panel isn't connected yet. */
  const pendingFocus = new Set<number>();

  async function queryWindow(windowId: number) {
    try {
      const raw = (await browser.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
      const tabs = raw.map(toTabInfo).filter((t): t is TabInfo => t !== null);
      const complete = raw.length === tabs.length && raw.every((t) => t.windowId === windowId);
      const completeOrder = complete && raw.every((t, i) => t.index === i);
      return { tabs, complete, completeOrder };
    } catch {
      // Window closed between the event and the query.
      return undefined;
    }
  }

  async function queryGroups(windowId: number): Promise<GroupInfo[] | undefined> {
    try {
      return (await browser.tabGroups.query({ windowId }))
        .map(toGroupInfo)
        .sort((a, b) => a.id - b.id);
    } catch {
      return undefined;
    }
  }

  /**
   * Live tab contents come from the browser; only explicit detachments survive worker
   * suspension in session storage. Waking up re-reads every window. Events that arrive before
   * this finishes accumulate in `pending` and are applied by the first flush.
   */
  /**
   * Windows the startup read found or held, with whether each is incognito. The window
   * list is queried separately and can miss one, but restart matching must still see it.
   */
  const startupWindows = new Map<number, boolean>();
  const ready: Promise<void> = (async () => {
    await detachedReady;
    const [all, listed, prior] = await Promise.all([
      browser.tabs.query({ windowType: 'normal' }),
      browser.windows.getAll({ windowTypes: ['normal'] }).catch(() => []),
      repair.restore(),
    ]);
    const byWindow = new Map<number, TabInfo[]>();
    for (const tab of all.sort((a, b) => a.index - b.index)) {
      const info = toTabInfo(tab);
      if (!info) {
        if (tab.windowId !== undefined) incompleteReads.add(tab.windowId);
        continue;
      }
      noteIcons([info]);
      let list = byWindow.get(info.windowId);
      if (!list) {
        list = [];
        byWindow.set(info.windowId, list);
      }
      list.push(info);
    }
    const groupsByWindow = new Map<number, GroupInfo[]>();
    for (const g of (await browser.tabGroups.query({}))
      .map(toGroupInfo)
      .sort((a, b) => a.id - b.id)) {
      const list = groupsByWindow.get(g.windowId) ?? [];
      list.push(g);
      groupsByWindow.set(g.windowId, list);
    }
    // A window the previous worker held, or one the browser lists but this read omits,
    // keeps its last good snapshot unless the read has every tab of it; then it is re-read.
    const seen = new Set(all.map((t) => t.id));
    const held = new Map<number, boolean>();
    for (const w of listed)
      if (w.id !== undefined && !byWindow.has(w.id)) held.set(w.id, w.incognito);
    for (const [w, tabs] of prior) {
      held.set(w, tabs === null);
      if (!tabs || fallbackRepairs(new Map([[w, tabs]]), byWindow.get(w) ?? []).has(w)) continue;
      // Tabs the read found stay as read; held tabs it did not see anywhere are appended.
      byWindow.set(w, [...(byWindow.get(w) ?? []), ...tabs.filter((t) => !seen.has(t.id))]);
    }
    store.apply(new ChangeSet(), byWindow, groupsByWindow);
    for (const [w, tabs] of byWindow) startupWindows.set(w, tabs[0]?.incognito ?? true);
    for (const [w, incognito] of held) startupWindows.set(w, incognito);
    for (const [w, incognito] of held) {
      repair.hold(w, incognito);
      markResync(w);
    }
  })();

  /**
   * Windows being re-read by tabs.query. A structural event for one of them may or may
   * not be in the query's result, so it can't be replayed; it marks the window instead.
   * Until `ready` every window counts as being queried.
   */
  let querying: Set<number> | 'all' = 'all';
  const nativeArrivals = new Set<number>();
  void ready.then(() => {
    if (querying === 'all') querying = new Set();
  });

  // Each window gets one group-query retry per group change.
  const groupRetries = new Set<number>();
  const flushTabs = async () => {
    await ready;
    const changes = pending;
    const coherent = coherentReads;
    pending = new ChangeSet();
    coherentReads = new Set();
    if (changes.isEmpty) return;
    applying = changes;
    for (const w of store.unreplayable(changes)) changes.resync.add(w);
    const reads = new Map<number, TabInfo[]>();
    const completeOrders = new Set<number>();
    const completeReads = new Set<number>();
    const resynced = new Map<number, TabInfo[]>();
    const groups = new Map<number, GroupInfo[]>();
    const gone = new Set<number>();
    const outsideFallback = new Set<number>();
    let fallback = new Map<number, TabInfo[]>();
    querying = new Set(changes.resync);
    try {
      await Promise.all([
        ...[...changes.resync].map(async (w) => {
          const result = await queryWindow(w);
          if (!result) return;
          reads.set(w, result.tabs);
          if (result.completeOrder) completeOrders.add(w);
          if (result.complete) completeReads.add(w);
        }),
        ...[...changes.groupWindows].map(async (w) => {
          const result = await queryGroups(w);
          if (result !== undefined) {
            groups.set(w, result);
            groupRetries.delete(w);
          } else if (
            !groupRetries.has(w) &&
            !pending.groupWindows.has(w) &&
            !pins.isWindowClosing(w)
          ) {
            groupRetries.add(w);
            pending.groupWindows.add(w);
            batcher.schedule();
          }
        }),
      ]);
      // A failed read is not absence: only the browser's missing-window error is (#61).
      const failed = [...changes.resync].filter(
        (w) => !reads.has(w) && !pins.isReplacing(w) && !coherent.has(w),
      );
      await Promise.all(
        failed.map((w) =>
          browser.windows.get(w, { windowTypes: ['normal', 'popup', 'app'] }).then(
            (window) => {
              if (window?.type === 'popup' || window?.type === 'app') outsideFallback.add(w);
            },
            (err: unknown) => void (windowGone(err, w) && gone.add(w)),
          ),
        ),
      );
      const due = failed.filter(
        (w) => !gone.has(w) && !outsideFallback.has(w) && repair.fallbackDue(w),
      );
      if (due.length > 0) {
        const raw = await browser.tabs.query({ windowType: 'normal' }).catch(() => []);
        const rows = raw.sort((a, b) => a.index - b.index).map(toTabInfo);
        const known = new Map(due.map((w) => [w, store.snapshot(w).tabs]));
        fallback = fallbackRepairs(
          known,
          rows.filter((t): t is TabInfo => t !== null),
        );
      }
    } finally {
      querying = new Set();
    }
    const invalidReads = new Set<number>();
    for (const w of coherent) {
      const tabs = reads.get(w);
      const incognito = windowIncognito(w);
      if (!tabs?.length || tabs.some((t) => t.windowId !== w || t.incognito !== incognito))
        invalidReads.add(w);
    }
    const current = (w: number) =>
      !invalidReads.has(w) &&
      !pending.resync.has(w) &&
      !pending.unlogged.has(w) &&
      !pending.ops.some((op) => op.windowId === w) &&
      (!coherent.has(w) || ![...pending.upserts.values()].some((t) => t.windowId === w));
    const queryOnly = new Set<number>();
    const replacementWindows = new Set<number>();
    for (const w of changes.resync) {
      const tabs = reads.get(w);
      const replacing = pins.isReplacing(w);
      const fresh = tabs !== undefined && current(w);
      uncertainOrder.add(w);
      // The normal-window fallback cannot recover a failed popup or app read.
      if (outsideFallback.has(w)) {
        repair.settle(w);
        continue;
      }
      if (!completeOrders.has(w) && !gone.has(w)) {
        // Held: explicit events still apply, a fallback repairs only this window.
        const repaired = fallback.get(w);
        if (repaired && current(w)) resynced.set(w, repaired);
        repair.hold(w, windowIncognito(w));
        if (repaired) void repair.persist();
        continue;
      }
      if ((replacing || coherent.has(w)) && !fresh) continue;
      if (tabs !== undefined && !fresh) {
        // A newer event came in during the read: read again rather than undo it.
        pending.resync.add(w);
        batcher.schedule();
        continue;
      }
      repair.settle(w);
      incompleteReads.delete(w);
      if (replacing) replacementWindows.add(w);
      const accepted = (tabs ?? []).filter((t) => !pins.hasReplacementDeparture(t));
      if (fresh && accepted.length === tabs.length) uncertainOrder.delete(w);
      for (const t of accepted) {
        if (!nativeArrivals.has(t.id) && t.pinned && !store.get(t.id)) queryOnly.add(t.id);
      }
      resynced.set(w, accepted);
    }
    for (const id of resynced.keys()) {
      if (pins.isWindowClosing(id)) resynced.set(id, []);
    }
    const patches = store.apply(changes, resynced, groups);
    applying = undefined;
    if (
      patches.some(
        (patch) =>
          repair.isHeld(patch.windowId) && patch.removed?.some((id) => changes.removed.has(id)),
      )
    )
      void repair.persist();
    for (const patch of patches) {
      if (!pins.isWindowClosing(patch.windowId))
        broadcast(patch.windowId, { type: 'patch', patch });
    }
    // The failed read confirms absence through windows.get, but cannot supply close contents.
    for (const w of gone) pins.onWindowRemoved(w, () => null);
    // Layouts follow the store; awaiting keeps the next flush from moving it underneath.
    await pins.afterFlush(
      [...patches.map((p) => p.windowId), ...replacementWindows, ...coherent],
      reads,
      queryOnly,
      current,
      changes,
      (w) => completeReads.has(w),
      (w) => !uncertainOrder.has(w),
    );
    if (patches.some((p) => !windowIncognito(p.windowId))) void publisher.schedule();
  };
  // A flush that throws must not leave its changes counted as pending for good (#145).
  // A flush that throws drops its change set, so its windows are read again; the limit
  // keeps an exception that repeats from looping (#147).
  let flushFailures = 0;
  const batcher = createBatcher(async () => {
    try {
      await flushTabs();
      flushFailures = 0;
    } catch (err) {
      const dropped = applying;
      if (dropped && ++flushFailures <= MAX_FLUSH_RETRIES) {
        dropped.requeue(pending, (id) => store.get(id));
        batcher.schedule();
      }
      throw err;
    } finally {
      applying = undefined;
    }
  });

  /** Whether tab events for the window wait for a flush, queued or being applied. */
  const tabsPending = (windowId: number): boolean =>
    [pending, applying].some((c) => c?.touches(windowId, (id) => store.get(id)));

  /** Whether a window is incognito: the window list first, then its tabs; unknown = yes. */
  function windowIncognito(windowId: number): boolean {
    const w = windowList.find((x) => x.id === windowId);
    if (w) return w.incognito;
    const tabs = store.snapshot(windowId).tabs;
    return tabs.length > 0 ? tabs.some((t) => t.incognito) : true;
  }

  /**
   * Window-scoped messages reach the panels that may see that window; `windows` is
   * filtered per panel and everything else unscoped (null) goes to every panel.
   */
  function broadcast(windowId: number | null, msg: WorkerMessage): void {
    const scope = windowId === null ? null : { incognito: windowIncognito(windowId) };
    for (const [port, sub] of subs) {
      if (!shouldDeliver(sub, scope)) continue;
      // The window list is per panel; an unknown-kind panel gets it with its snapshots.
      if (msg.type === 'windows' && sub.incognito === null) continue;
      const out =
        msg.type === 'windows'
          ? { ...msg, windows: visibleWindows(sub.incognito, msg.windows) }
          : msg;
      try {
        port.postMessage(out);
      } catch {
        // Port died without onDisconnect firing yet; cleanup happens there.
      }
    }
  }

  function markResync(windowId: number, coherent?: true): ChangeSet {
    if (coherent) coherentReads.add(windowId);
    pending.resync.add(windowId);
    batcher.schedule();
    return pending;
  }

  const listedNormal = (id: number) =>
    startupWindows.has(id) || windowList.some((w) => w.id === id);

  // An omitted window may still be opening. Retry once only if both reads are inconclusive.
  async function confirmNormalWindow(id: number): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await ready;
        if (listedNormal(id)) return true;
        const win = await browser.windows.get(id, { windowTypes: ['normal', 'popup', 'app'] });
        return win.type === 'normal';
      } catch (err) {
        if (windowGone(err, id)) return false;
        // A transient lookup failure can still be resolved by the normal-window list.
        const wins = await browser.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
        if (wins.some((w) => w.id === id)) return true;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return false;
  }

  const checkingWindows = new Set<number>();
  // Tab events carry no window type and can precede the normal-window list. Coalesce
  // those events into one fresh read, but only after ruling out popup and app windows.
  async function markTabResync(id: number): Promise<void> {
    if (checkingWindows.has(id)) return;
    if (!listedNormal(id)) {
      checkingWindows.add(id);
      try {
        if (!(await confirmNormalWindow(id))) return;
      } finally {
        checkingWindows.delete(id);
      }
    }
    markResync(id);
  }

  function noteNativeArrival(tabId: number): void {
    pins.keepAdoptedPin(tabId);
    if (nativeArrivals.has(tabId)) return;
    nativeArrivals.add(tabId);
    setTimeout(() => nativeArrivals.delete(tabId), 5000);
  }

  /**
   * Records a structural event to apply locally, which saves a full-window tabs.query
   * (about 37 ms for 1,400 tabs). A window being queried right now gets a resync
   * instead: the event may already be in the query's result.
   */
  function logOp(op: TabOp): void {
    if (op.kind !== 'remove' && !listedNormal(op.windowId)) {
      void markTabResync(op.windowId);
      return;
    }
    if (querying === 'all' || querying.has(op.windowId)) {
      if (op.kind === 'remove') pending.unlogged.add(op.windowId);
      else pending.resync.add(op.windowId);
    } else if (!pending.resync.has(op.windowId)) {
      pending.ops.push(op);
    }
    batcher.schedule();
  }

  function orderBeforeEvent(windowId: number): number[] | undefined {
    if (querying === 'all' || uncertainOrder.has(windowId)) return undefined;
    return store.orderBeforeEvent(windowId, applying ? [applying, pending] : [pending]);
  }

  // 0.3s after the redirected page loads, move focus from the address bar to the page's
  // search box. Needs the optional site access; without it the script is refused and skipped.
  function focusPageSearch(tabId: number): void {
    const onLoaded = (id: number, change: { status?: string }) => {
      if (id !== tabId || change.status !== 'complete') return;
      browser.tabs.onUpdated.removeListener(onLoaded);
      setTimeout(() => {
        browser.scripting
          .executeScript({
            target: { tabId },
            func: () => {
              const box = document.querySelector<HTMLElement>(
                'input[type=search], [role=search] input, [name=q], [role=searchbox]',
              );
              window.focus();
              box?.focus();
            },
          })
          .catch((err: unknown) => console.debug('[vc] new tab search focus skipped', err));
      }, 300);
    };
    browser.tabs.onUpdated.addListener(onLoaded);
    // Stop waiting if the page never finishes loading.
    setTimeout(() => browser.tabs.onUpdated.removeListener(onLoaded), 30_000);
  }

  const pendingPrivateNewTabs = new Set<number>();
  // Browser-opened blank tabs (Ctrl+T, + button) are swapped for the configured new-tab URL.
  // Not pinned ones: those are a pin reopening on its own new-tab home, and a swap unpins it.
  function redirectNewTab(id: number, tab: Browser.tabs.Tab): void {
    void settingsNow()
      .then(async ({ tabs }) => {
        if (!tabs.newTabUrl) return;
        // A tab Chrome opened keeps the address bar focused even after navigating, so
        // open the URL in a tab of our own (page focused) and close Chrome's blank one.
        const next = await browser.tabs.create({
          windowId: tab.windowId,
          index: tab.index,
          url: tabs.newTabUrl,
          active: tab.active,
        });
        if (next.id === undefined) return;
        if (tab.groupId !== undefined && tab.groupId !== -1)
          await browser.tabs.group({ groupId: tab.groupId, tabIds: [next.id] });
        await browser.tabs.remove(id);
        focusPageSearch(next.id);
      })
      .catch((err: unknown) => console.debug('[vc] new tab redirect failed', err));
  }

  browser.tabs.onCreated.addListener((tab) => {
    const info = toTabInfo(tab);
    if (info) {
      pins.onTabInserted(info.windowId, info.id, tab.index, info.incognito);
      noteNativeArrival(info.id);
      logOp({ kind: 'create', windowId: tab.windowId, tab: info, index: tab.index });
    } else void markTabResync(tab.windowId);
    void placeChildTab(tab).catch((err: unknown) =>
      console.debug('[vc] child tab placement failed', err),
    );
    const id = tab.id;
    if (id === undefined || tab.pinned) return;
    const url = tab.pendingUrl ?? tab.url;
    if (isNewTabUrl(url)) redirectNewTab(id, tab);
    // Firefox can publish the private new-tab URL only after creating an about:blank tab.
    else if (import.meta.env.FIREFOX && tab.incognito && url === 'about:blank')
      pendingPrivateNewTabs.add(id);
  });
  // Tab rules (Settings): kept in memory, refreshed from the settings below.
  let tabRules: TabRule[] = [];
  browser.tabs.onUpdated.addListener((id, changeInfo, tab) => {
    if (
      import.meta.env.FIREFOX &&
      // A status-only completion can precede Firefox's private new-tab URL event.
      (changeInfo.url !== undefined ||
        (changeInfo.status === 'complete' &&
          tab.url &&
          tab.url !== 'about:blank' &&
          !isNewTabUrl(tab.url))) &&
      pendingPrivateNewTabs.delete(id) &&
      tab.incognito &&
      !tab.pinned &&
      isNewTabUrl(changeInfo.url)
    )
      redirectNewTab(id, tab);
    const unlinked = !import.meta.env.FIREFOX && changeInfo.groupId === -1;
    // Chromium can unlink pins and groups from already detached tabs during removal.
    if (tab.index < 0 && (changeInfo.pinned === false || unlinked)) return;
    if (changeInfo.url && tabRules.length)
      void applyTabRule(tab, tabRules).catch((err: unknown) =>
        console.debug('[vc] tab rule failed', err),
      );
    const info = toTabInfo(tab);
    if (!info) return;
    if (changeInfo.pinned !== undefined) {
      pins.onPinUpdated(info, tab.index);
      noteNativeArrival(info.id);
    }
    if (changeInfo.favIconUrl) noteIcons([info]);
    // A group unlink can wake the worker before the closing window's tabs are read.
    if (unlinked && changeInfo.pinned === undefined && !changeInfo.url && querying === 'all') {
      void ready.then(() => {
        if (store.get(info.id)?.windowId === info.windowId && !pins.isWindowClosing(info.windowId))
          void markTabResync(info.windowId);
      });
      return;
    }
    pending.upserts.set(info.id, info);
    // Older Chromium also reports teardown unlinks at the tab's original index.
    const groupMayMove =
      changeInfo.groupId !== undefined &&
      (!unlinked || store.order(info.windowId)[tab.index] !== info.id);
    if (changeInfo.pinned !== undefined || groupMayMove) void markTabResync(info.windowId);
    batcher.schedule();
  });
  browser.tabs.onRemoved.addListener((tabId, { windowId, isWindowClosing }) => {
    if (import.meta.env.FIREFOX) pendingPrivateNewTabs.delete(tabId);
    if (isWindowClosing) pins.onWindowClosing(windowId, closeSnapshot);
    pins.onTabRemoved(tabId, windowId, isWindowClosing);
    pins.keepAdoptedPin(tabId, null);
    suspender.onRemoved(tabId);
    void detachedReady.then(async () => {
      if (detachedTabs.delete(tabId)) await saveDetached();
    });
    pending.removed.add(tabId);
    pending.upserts.delete(tabId);
    logOp({ kind: 'remove', windowId, tabId });
  });
  browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
    // The store is at most one flush behind, which is plenty for an idle timer.
    const previous = store.snapshot(windowId).tabs.find((t) => t.active && t.id !== tabId);
    suspender.onActivated(tabId, previous?.id);
    pending.activations.set(windowId, tabId);
    batcher.schedule();
  });
  browser.tabs.onMoved.addListener((tabId, { windowId, fromIndex, toIndex }) => {
    if (fromIndex !== toIndex) pins.onPinMoved(windowId, tabId, fromIndex, toIndex);
    logOp({ kind: 'move', windowId, tabId, from: fromIndex, to: toIndex });
  });
  // The new window is queried rather than given the tab's last known state: Chrome
  // changes a tab on the way (a pinned tab moved by the API arrives unpinned) and reports
  // that against the old window, before the detach.
  browser.tabs.onAttached.addListener((id, { newWindowId, newPosition }) => {
    pins.onTabInserted(newWindowId, id, newPosition);
    noteNativeArrival(id);
    void markTabResync(newWindowId);
  });
  browser.tabs.onDetached.addListener((tabId, { oldWindowId, oldPosition }) => {
    pins.onTabDeparted(oldWindowId, tabId, oldPosition);
    pins.keepAdoptedPin(tabId, oldWindowId);
    logOp({ kind: 'detach', windowId: oldWindowId, tabId, position: oldPosition });
  });
  browser.tabs.onReplaced.addListener((added, removed) => {
    // Discards and prerender/instant swaps replace the tab id in place.
    const swap = pins.onReplaced(added, removed);
    pending.removed.add(removed);
    if (swap.windowId !== undefined) void markTabResync(swap.windowId);
    batcher.schedule();
    browser.tabs.get(added).then(
      (t) => {
        const source = swap.lookup(toTabInfo(t) ?? undefined);
        if (source !== undefined && source !== t.windowId) void markTabResync(source);
        void markTabResync(t.windowId);
      },
      () => {
        const source = swap.lookup();
        if (source !== undefined) void markTabResync(source);
      },
    );
  });

  const GROUP_COMMANDS = new Set<string>([
    'autoGroup',
    'group',
    'ungroup',
    'updateGroup',
    'move',
    'moveGroup',
    'closeGroup',
  ]);
  const markGroups = (g: { windowId: number }) => {
    groupRetries.delete(g.windowId);
    pending.groupWindows.add(g.windowId);
    batcher.schedule();
  };
  browser.tabGroups.onCreated.addListener(markGroups);
  browser.tabGroups.onUpdated.addListener(markGroups);
  browser.tabGroups.onRemoved.addListener(markGroups);
  browser.tabGroups.onMoved.addListener(markGroups);

  // --- Windows -------------------------------------------------------------------------

  let windowList: WindowInfo[] = [];
  async function refreshWindows(): Promise<void> {
    const wins = await browser.windows.getAll({ windowTypes: ['normal'] });
    const next = wins
      .filter((w): w is typeof w & { id: number } => w.id !== undefined)
      .map((w) => ({ id: w.id, incognito: w.incognito, focused: w.focused }))
      .sort((a, b) => a.id - b.id);
    if (JSON.stringify(next) === JSON.stringify(windowList)) return;
    const prev = windowList;
    windowList = next;
    broadcast(null, { type: 'windows', windows: windowList });
    // Panels drop patches for windows they haven't been told about, so a new window's
    // first patch may be lost; its snapshot is taken from the store right now, which is
    // what later patches are diffed against.
    const ports = [...subs.keys()];
    const plan = snapshotPlan(prev, next, [...subs.values()]);
    plan.forEach((ids, i) => {
      const port = ports[i] as Browser.runtime.Port;
      for (const id of ids) {
        try {
          port.postMessage({
            type: 'snapshot',
            windowId: id,
            ...store.snapshot(id),
          } satisfies WorkerMessage);
        } catch {}
      }
      if (ids.length === 0) return;
      void pins.loaded.then(() => {
        for (const id of ids) {
          try {
            port.postMessage({
              type: 'layout',
              windowId: id,
              layout: pins.layoutOf(id),
            } satisfies WorkerMessage);
          } catch {}
        }
      });
    });
  }
  const onWindowsChanged = () => void refreshWindows().catch(() => {});
  browser.windows.onCreated.addListener(onWindowsChanged);
  browser.windows.onRemoved.addListener(onWindowsChanged);
  browser.windows.onFocusChanged.addListener(onWindowsChanged);
  const windowsReady = refreshWindows().catch(() => {});

  // --- Pinned layouts ---------------------------------------------------------------------

  /** A toast for the window's panel, if one is open; otherwise it is dropped. */
  const noticeTo = (windowId: number, text: string) => {
    for (const [port, sub] of subs) {
      if (sub.windowId !== windowId) continue;
      try {
        port.postMessage({ type: 'notice', level: 'info', text } satisfies WorkerMessage);
      } catch {}
    }
  };

  // WXT's Chromium-based types omit Firefox's sessions window values.
  const firefoxSessions = browser.sessions as typeof browser.sessions & {
    getWindowValue(id: number, key: string): Promise<unknown>;
    setWindowValue(id: number, key: string, value: string): Promise<void>;
  };
  const windowIdentityKey = 'vc:layout-window';
  const pins = new PinManager({
    store,
    ready: Promise.all([ready, windowsReady]).then(() => {}),
    tabsApi: browser.tabs,
    storage: { local: browser.storage.local, session: browser.storage.session },
    windows: () => {
      const listed = new Set(windowList.map((w) => w.id));
      const unlisted = [...startupWindows]
        .filter(([id]) => !listed.has(id))
        .map(([id, incognito]) => ({ id, incognito, focused: false }));
      return unlisted.length ? [...windowList, ...unlisted] : windowList;
    },
    ...(import.meta.env.FIREFOX
      ? {
          windowIdentity: {
            get: (id: number) => firefoxSessions.getWindowValue(id, windowIdentityKey),
            set: (id: number, value: string) =>
              firefoxSessions.setWindowValue(id, windowIdentityKey, value),
          },
        }
      : {
          // Async, so a missing API rejects into the callers' catch instead of throwing.
          recentlyClosed: async () => browser.sessions.getRecentlyClosed(),
          liveWindows: async () =>
            browser.windows.getAll({ populate: true, windowTypes: ['normal'] }),
        }),
    broadcast,
    notice: noticeTo,
    closingWindow: async (tabId, windowId) => {
      const [tab, closed] = await Promise.all([
        browser.tabs.get(tabId).catch(() => null),
        browser.windows.get(windowId).then(
          () => false,
          (err: unknown) =>
            err instanceof Error && err.message === `Invalid window ID: ${windowId}`,
        ),
      ]);
      return closed && tab?.id === tabId && tab.windowId === windowId;
    },
    // Only the browser's own missing-window error confirms absence (#61).
    windowGone: (windowId) =>
      browser.windows.get(windowId).then(
        () => false,
        (err: unknown) => (windowGone(err, windowId) ? true : null),
      ),
    tabsPending,
    // A flush can queue a re-read of its own; after a few rounds the caller refuses instead.
    drainTabs: async (windowId) => {
      for (let i = 0; i < 3 && tabsPending(windowId); i++) {
        batcher.schedule();
        await batcher.flushed();
      }
    },
    windowReadHeld: (windowId) => repair.isHeld(windowId),
    // A listed window whose tabs have not reached the store yet is unread, not empty.
    storeComplete: (windowId) =>
      store.order(windowId).length > 0 &&
      !incompleteReads.has(windowId) &&
      !repair.isHeld(windowId),
    requestResync: markResync,
    orderBeforeEvent,
    // Called asynchronously (layouts load after `ready`), once `publisher` exists.
    onChange: () => publisher.schedule(),
  });
  browser.windows.onRemoved.addListener((id) => {
    // Reads the close evidence before the window's read state is forgotten.
    pins.onWindowRemoved(id, closeSnapshot);
    groupRetries.delete(id);
    uncertainOrder.delete(id);
    incompleteReads.delete(id);
    startupWindows.delete(id);
    repair.settle(id);
    display.windowRemoved(id);
  });
  browser.windows.onFocusChanged.addListener((id) => pins.onWindowFocused(id));

  // --- Commands ---------------------------------------------------------------------------

  const settingsNow = async () =>
    migrateSettings((await browser.storage.sync.get('settings')).settings);

  // --- Sync (see shared/sync.ts) -----------------------------------------------------------

  const publisher = createSyncPublisher({
    sync: browser.storage.sync,
    local: browser.storage.local,
    workspaces: async () => {
      await pins.loaded;
      return pins.syncWorkspaces();
    },
    held: async () => {
      await pins.loaded;
      return pins.heldWorkspaces();
    },
    sessions: listSessions,
    settings: async () => (await settingsNow()).sync,
    platform: async () => (await browser.runtime.getPlatformInfo()).os,
  });
  // --- Scheduled full backup (see backup/scheduler.ts) -------------------------------------
  const backupDeps = {
    storage: browser.storage.local,
    target: (cfg: BackupConfig) => makeTarget(cfg, downloadsTarget),
    version: browser.runtime.getManifest().version,
    device: async () => {
      const d = (await browser.storage.local.get(DEVICE_KEY))[DEVICE_KEY] as
        | { id?: string; name?: string }
        | undefined;
      return [d?.name, d?.id].filter(Boolean).join('-');
    },
    collect: async () => {
      await pins.loaded;
      const [sync, local] = await Promise.all([
        browser.storage.sync.get(null),
        browser.storage.local.get([SESSIONS_KEY, 'customCss']),
      ]);
      const themes = parseCustomThemes(sync);
      return {
        settings: migrateSettings(sync.settings),
        themes,
        layouts: await pins.backupLayouts(),
        sessions: local[SESSIONS_KEY],
        customCss: local.customCss,
      };
    },
  };
  /** A "!" on the toolbar icon when scheduled backups are failing or have stopped. */
  async function refreshBackupBadge(): Promise<void> {
    const s = await browser.storage.local.get([BACKUP_CONFIG_KEY, BACKUP_STATUS_KEY]);
    const health = backupHealth(
      parseConfig(s[BACKUP_CONFIG_KEY]),
      parseStatus(s[BACKUP_STATUS_KEY]),
      Date.now(),
    );
    const warn = health === 'failed' || health === 'stale';
    await browser.action.setBadgeText({ text: warn ? '!' : '' });
    if (warn) await browser.action.setBadgeBackgroundColor({ color: '#c0392b' });
  }
  async function configureBackupAlarm(): Promise<void> {
    const cfg = parseConfig(
      (await browser.storage.local.get(BACKUP_CONFIG_KEY))[BACKUP_CONFIG_KEY],
    );
    const minutes = intervalMinutes(cfg.interval);
    const existing = await browser.alarms.get(BACKUP_ALARM);
    if (minutes === 0) {
      if (existing) await browser.alarms.clear(BACKUP_ALARM);
    } else if (existing?.periodInMinutes !== minutes) {
      await browser.alarms.create(BACKUP_ALARM, { periodInMinutes: minutes });
    }
  }
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[BACKUP_CONFIG_KEY] || changes[BACKUP_STATUS_KEY]))
      void refreshBackupBadge().catch(() => {});
    if (area === 'local' && changes[BACKUP_CONFIG_KEY])
      void configureBackupAlarm().catch((err: unknown) =>
        console.warn('[vc] backup alarm failed', err),
      );
  });
  void configureBackupAlarm().catch((err: unknown) =>
    console.warn('[vc] backup alarm failed', err),
  );
  // Fresh installs only (not updates) get the one-time welcome card in the panel.
  browser.runtime.onInstalled.addListener((d) => {
    if (d.reason === 'install') void browser.storage.local.set({ 'vc:welcome': 'pending' });
  });
  void refreshBackupBadge().catch(() => {});
  // Tabs that came due while the browser was closed reopen now; then arm the next alarm.
  void wakeDue()
    .then(scheduleSnoozeAlarm)
    .catch(() => {});

  const syncAlarm = 'vc-auto-sync';
  async function configureSyncAlarm(): Promise<void> {
    const prefs = (await settingsNow()).sync;
    const minutes = prefs.workspaces || prefs.sessions ? prefs.intervalMinutes : 0;
    const existing = await browser.alarms.get(syncAlarm);
    if (minutes === 0) {
      if (existing) await browser.alarms.clear(syncAlarm);
    } else if (existing?.periodInMinutes !== minutes) {
      await browser.alarms.create(syncAlarm, { periodInMinutes: minutes });
    }
  }
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === SNOOZE_ALARM) void wakeDue().catch(() => {});
    if (alarm.name === REPAIR_ALARM) repair.retryAll();
    if (alarm.name === BACKUP_ALARM) void runBackup(backupDeps).then(refreshBackupBadge);
    if (alarm.name === syncAlarm)
      void pins.loaded
        .then(() => publisher.auto())
        .catch((err: unknown) => console.warn('[vc] automatic sync failed', err));
  });
  void configureSyncAlarm().catch((err: unknown) => console.warn('[vc] sync alarm failed', err));
  // Saved sessions and the sync switches live outside the layouts. Other settings aren't
  // part of the document; a switch takes effect at once (off removes what was shared).
  let syncPrefs = '';
  void settingsNow().then((s) => {
    syncPrefs = JSON.stringify(s.sync);
    display.setMode(s.display.mode);
    tabRules = s.rules;
  });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SESSIONS_KEY in changes) publisher.schedule();
    if (area === 'sync' && 'settings' in changes) {
      const settings = migrateSettings(changes.settings?.newValue);
      if (settings.display.mode !== display.mode) display.setMode(settings.display.mode);
      tabRules = settings.rules;
      const next = JSON.stringify(settings.sync);
      if (next === syncPrefs) return;
      const previous = syncPrefs
        ? (JSON.parse(syncPrefs) as { workspaces: boolean; sessions: boolean })
        : null;
      syncPrefs = next;
      void configureSyncAlarm().catch((err: unknown) =>
        console.warn('[vc] sync alarm failed', err),
      );
      if (
        previous &&
        (previous.workspaces !== settings.sync.workspaces ||
          previous.sessions !== settings.sync.sessions)
      )
        void publisher.now();
      else void publisher.schedule(true);
    }
  });
  void pins.loaded.then(() => publisher.schedule());
  const syncDeps: SyncCommandDeps = {
    publisher,
    pins,
    syncArea: browser.storage.sync,
    createWindow: () => browser.windows.create({ focused: true }) as Promise<{ id?: number }>,
    restoreSession: restoreSessionValue,
    keepSession: addSession,
    restoreDiscarded: async () => (await settingsNow()).sessions.restoreDiscarded,
  };
  const deps: CommandDeps = {
    windows: (scope, windowId) =>
      (scope === 'all' ? windowList.map((w) => w.id) : [windowId]).map((id) => store.snapshot(id)),
    tab: (id) => store.get(id),
    restoreDiscarded: async () => (await settingsNow()).sessions.restoreDiscarded,
    newTabUrl: async () => (await settingsNow()).tabs.newTabUrl,
    layouts: pins,
    chrome: { tabs: browser.tabs, windows: browser.windows },
  };

  const suspender = createSuspender(async () => {
    await ready;
    return windowList.map((w) => store.snapshot(w.id));
  });
  suspender.register();

  browser.runtime.onMessage.addListener((raw, sender, respond) => {
    if (
      sender.id !== browser.runtime.id ||
      !sender.url ||
      new URL(sender.url).protocol !== EXTENSION_SCHEME ||
      new URL(sender.url).pathname !== '/sidepanel.html'
    )
      return;
    if (raw?.type === 'relay') {
      if (!import.meta.env.FIREFOX) {
        respond({ ok: false, error: 'Relay is Firefox-only' });
        return;
      }
      void (async () => {
        const token = (await browser.storage.local.get(POPUP_TOKEN_KEY))[POPUP_TOKEN_KEY];
        const plan = planRelay(raw, sender, token);
        respond(
          'error' in plan
            ? { ok: false, error: plan.error }
            : await runRelay(plan, sender.tab?.windowId ?? -1),
        );
      })();
      return true;
    }
    if (!import.meta.env.FIREFOX && raw?.type === 'reopenClosedWindow') {
      const { sessionId } = raw;
      if (sender.tab?.incognito || typeof sessionId !== 'string' || !sessionId) {
        respond({ ok: false, error: 'Could not restore that window.' });
        return;
      }
      void pins
        .restoreRecentlyClosed(sessionId, () => browser.sessions.restore(sessionId))
        .then(rejectPrivateSessionRestore)
        .then(
          () => respond({ ok: true }),
          (err: unknown) =>
            respond({
              ok: false,
              error: err instanceof Error ? err.message : 'Could not restore that window.',
            }),
        );
      return true;
    }
    if (raw?.type === 'importTabs') {
      const result = importTabs(raw);
      void result.then(respond);
      return true;
    }
    if (raw?.type === 'runBackup') {
      const clicked = raw.config === undefined ? undefined : parseConfig(raw.config);
      void runBackup(backupDeps, true, clicked).then((s) => {
        respond(s);
        void refreshBackupBadge();
      });
      return true;
    }
    if (raw?.type === 'restoreSessions') {
      // Same validation as sessions read from storage.
      const sessions = parseSessions(raw.sessions);
      void addSessions(sessions)
        .then((count) => ({ ok: true, count }))
        .catch(() => ({ ok: false, error: 'Couldn’t restore sessions' }))
        .then(respond);
      return true;
    }
    if (raw?.type !== 'backupLayouts' && raw?.type !== 'restoreBackupLayouts') return;
    void (async () => {
      try {
        await pins.loaded;
        if (raw.type === 'backupLayouts') return { ok: true, layouts: await pins.backupLayouts() };
        return { ok: true, count: await pins.restoreBackupLayouts(raw.layouts) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Couldn’t back up or restore layouts',
        };
      }
    })().then(respond);
    return true;
  });

  /** A file from another tab manager → a saved session (Settings → Backup → Import). */
  async function importTabs(raw: {
    text?: unknown;
    name?: unknown;
  }): Promise<{ ok: boolean; count?: number; error?: string }> {
    if (typeof raw.text !== 'string' || raw.text.length > 10_000_000)
      return { ok: false, error: 'The file is too large or empty' };
    const win = parseImport(raw.text);
    if (!win) return { ok: false, error: 'No tabs found in this file' };
    const name =
      typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 100) : 'Imported';
    // Same validation as sessions read from storage or another device.
    const [session] = parseSessions([
      { id: 'import', name, createdAt: Date.now(), windows: [win] },
    ]);
    if (!session) return { ok: false, error: 'No tabs found in this file' };
    await addSession(session);
    return { ok: true, count: session.windows[0]?.tabs.length ?? 0 };
  }

  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== PANEL_PORT_NAME || port.sender?.id !== browser.runtime.id) return;

    port.onMessage.addListener(async (raw) => {
      const msg = parsePanelMessage(raw);
      if (!msg) return;
      if (msg.type === 'ping') {
        try {
          port.postMessage({ type: 'pong' } satisfies WorkerMessage);
        } catch {
          // Panel closed before the reply.
        }
        return;
      }
      if (msg.type === 'subscribe') {
        // Re-subscribing keeps a known kind (it can't change for a window); a new port is
        // unknown, hence sent nothing, until the window list has loaded.
        const surface = msg.surface ?? 'sidebar';
        subs.set(port, {
          windowId: msg.windowId,
          incognito: subs.get(port)?.incognito ?? null,
          surface,
        });
        if (surface === 'popup' && !popupPorts.has(port)) {
          popupPorts.add(port);
          eventRelay?.popupOpened();
        }
        await ready;
        await windowsReady;
        await pins.loaded;
        const incognito = windowIncognito(msg.windowId);
        subs.set(port, { windowId: msg.windowId, incognito, surface });
        // Patches are deltas against the store, so a snapshot of the store as it is now
        // lines up exactly with the next patch, even if events are still pending.
        const visible = visibleWindows(incognito, windowList);
        const ids = visible.map((w) => w.id);
        if (!ids.includes(msg.windowId)) ids.unshift(msg.windowId);
        try {
          port.postMessage({ type: 'windows', windows: visible } satisfies WorkerMessage);
          for (const id of ids) {
            port.postMessage({
              type: 'snapshot',
              windowId: id,
              ...store.snapshot(id),
            } satisfies WorkerMessage);
          }
          // Outside the pins queue; layoutOf is synchronous and at most creates an empty layout.
          for (const id of ids) {
            port.postMessage({
              type: 'layout',
              windowId: id,
              layout: pins.layoutOf(id),
            } satisfies WorkerMessage);
          }
          port.postMessage({ type: 'setups', setups: pins.setups() } satisfies WorkerMessage);
          if (pendingFocus.delete(msg.windowId))
            port.postMessage({ type: 'focusSearch' } satisfies WorkerMessage);
        } catch {
          // Panel closed while we waited.
        }
        return;
      }
      const home = subs.get(port)?.windowId ?? null;
      await windowsReady;
      const sub = subs.get(port);
      const kind = sub ? (sub.incognito ?? windowIncognito(sub.windowId)) : null;
      if (
        crossesKind(
          msg,
          kind,
          (id) => store.get(id)?.incognito,
          (id) => windowList.find((w) => w.id === id)?.incognito,
          (id) => windowList.find((w) => store.groups(w.id).some((g) => g.id === id))?.incognito,
        )
      ) {
        console.warn('[vc] refused a panel command naming the other window kind:', msg.type);
        return;
      }
      try {
        const result = isPinMessage(msg)
          ? await runPinCommand(msg, pins, deps, kind)
          : isSyncMessage(msg)
            ? await runSyncCommand(msg, syncDeps)
            : await runCommand(msg, deps);
        // Chrome retains a moved tab's opener, so edge drops explicitly detach it.
        if (msg.type === 'move') {
          await detachedReady;
          for (const id of msg.tabIds) detachedTabs.add(id);
          await saveDetached();
          markResync(msg.target.windowId);
        }
        // Chrome does not emit onUpdated for an opener-only change.
        if (msg.type === 'nestTab') {
          await detachedReady;
          detachedTabs.delete(msg.tabId);
          await saveDetached();
          markResync((await browser.tabs.get(msg.tabId)).windowId);
        }
        if (result) {
          const reply: WorkerMessage =
            typeof result === 'string' ? { type: 'notice', level: 'info', text: result } : result;
          port.postMessage(reply);
        }
      } catch (err) {
        // Tabs can vanish between the click and the call; those failures are expected
        // noise and the panel converges through events. Session restores are reported.
        console.debug('[vc] command failed', msg.type, err);
        if (
          msg.type === 'reload' ||
          msg.type === 'bookmarkTabs' ||
          msg.type === 'reopenClosedTab' ||
          msg.type === 'restoreSession' ||
          msg.type === 'saveSession' ||
          msg.type === 'moveToNewWindow' ||
          msg.type === 'autoGroup' ||
          msg.type === 'setupOpen' ||
          msg.type === 'folderNewTab' ||
          isSyncMessage(msg)
        ) {
          const text = `Couldn't complete that: ${err instanceof Error ? err.message : 'unknown error'}`;
          try {
            port.postMessage({ type: 'notice', level: 'error', text } satisfies WorkerMessage);
          } catch {}
        }
      }
      // chrome.tabGroups.onUpdated is not reliably delivered for API-driven changes
      // (observed: no event for title/colour/collapsed updates on headless Chrome 145), so
      // group commands re-read the affected windows' groups. Unchanged lists cost nothing.
      if (GROUP_COMMANDS.has(msg.type)) {
        if (home !== null) markGroups({ windowId: home });
        if (msg.type === 'move') markGroups({ windowId: msg.target.windowId });
        if (msg.type === 'autoGroup') markGroups({ windowId: msg.windowId });
      }
    });

    port.onDisconnect.addListener(() => {
      subs.delete(port);
      if (popupPorts.delete(port)) eventRelay?.popupClosed();
    });
  });

  // --- Global shortcuts and context menus -------------------------------------------------

  /**
   * Opens the panel for a tab's window, as the Display setting says. Must run synchronously
   * in the gesture (sidePanel.open), before any await.
   */
  function openPanel(tab: TargetTab, toggle = false): void {
    void display.open(tab, { toggle, sidebarOpen: hasPanel(tab.windowId) });
  }

  async function activeTab(windowId?: number): Promise<TabInfo | undefined> {
    const [t] = await browser.tabs.query(
      windowId === undefined
        ? { active: true, lastFocusedWindow: true }
        : { active: true, windowId },
    );
    return t ? (browserTabInfo(t) ?? undefined) : undefined;
  }

  async function suspendFrom(tab: TabInfo | undefined, others: boolean): Promise<void> {
    if (!tab) return;
    if (others) await runCommand({ type: 'discardOthers', tabId: tab.id }, deps);
    else await runCommand({ type: 'discard', tabIds: [tab.id] }, deps);
  }

  const mru = createMruCycle();
  browser.commands.onCommand.addListener((command, tab) => {
    const windowId = tab?.windowId;
    switch (command) {
      case 'toggle-side-panel':
        // close() exists from Chrome 141; older versions can only open.
        if (tab && windowId !== undefined) openPanel(targetOf(tab), true);
        return;
      case 'focus-search': {
        if (!tab || windowId === undefined) return;
        const connected = [...subs].filter(([, s]) => s.windowId === windowId);
        if (!connected.length) {
          pendingFocus.add(windowId);
          openPanel(targetOf(tab));
        }
        for (const [port] of connected)
          port.postMessage({ type: 'focusSearch' } satisfies WorkerMessage);
        return;
      }
      case 'mru-back':
      case 'mru-forward': {
        if (windowId === undefined) return;
        void browser.tabs.query({ windowId }).then((tabs) => {
          const id = mru.next(windowId, tabs, Date.now(), command === 'mru-back' ? 1 : -1);
          if (id !== undefined) return browser.tabs.update(id, { active: true });
        });
        return;
      }
      case 'suspend-tab':
      case 'suspend-other-tabs':
        void activeTab(windowId).then((t) => suspendFrom(t, command === 'suspend-other-tabs'));
        return;
    }
  });

  registerContextMenus({
    openPanel,
    suspend: (tab, others) => void suspendFrom(tab, others),
    neverSuspend: async (tab) => {
      // The whitelist is in storage.sync: an incognito site must never reach it.
      if (tab.incognito) return;
      const s = await settingsNow();
      const host = hostOf(tab.url);
      if (!host || s.suspend.whitelist.includes(host)) return;
      s.suspend.whitelist = [...s.suspend.whitelist, host];
      await saveSettings(browser.storage.sync, migrateSettings(s));
    },
    saveWindow: async (windowId) => {
      const name = `Window · ${new Date().toLocaleString()}`;
      // E.g. an incognito window can't be saved; without a panel there is nowhere to say so.
      const text = await runCommand({ type: 'saveSession', scope: 'window', windowId, name }, deps);
      if (text) noticeTo(windowId, text);
    },
  });
}

function targetOf(tab: Browser.tabs.Tab): TargetTab {
  return { id: tab.id, windowId: tab.windowId, incognito: tab.incognito };
}
