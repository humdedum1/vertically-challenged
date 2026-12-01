/**
 * Restart matching: after a Chrome restart every tab and window id changes, so saved
 * layouts are re-attached by pinned-tab URLs and saved URLs from named windows.
 * Pure; the worker applies the result.
 */
import { flattenItems, MAX_ITEMS, type PinItem, type WindowLayout } from '../../shared/layout';

export interface PinnedTabLite {
  id: number;
  url: string;
  title: string;
}

export interface Match {
  layoutId: string;
  bind: Map<string, number>;
}

/** Fragments change without the page changing, so they never count. Unparseable URLs stay raw. */
function normalise(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

function originOf(url: string): string | null {
  try {
    const o = new URL(url).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

/** Pairs a window's pinned tabs with a layout's items: exact URLs first, then same origin. */
export function pair(
  items: readonly PinItem[],
  tabs: readonly PinnedTabLite[],
): Map<string, number> {
  const keyed = items.map((item) => ({
    item,
    urls: [normalise(item.lastUrl), normalise(item.homeUrl)],
    origins: [originOf(item.lastUrl), originOf(item.homeUrl)],
  }));
  const bind = new Map<string, number>();
  const take = (tab: PinnedTabLite, hit: (k: (typeof keyed)[number]) => boolean): boolean => {
    const k = keyed.find((x) => !bind.has(x.item.id) && hit(x));
    if (!k) return false;
    bind.set(k.item.id, tab.id);
    return true;
  };

  const left: PinnedTabLite[] = [];
  for (const tab of tabs) {
    const u = normalise(tab.url);
    if (!take(tab, (k) => k.urls.includes(u))) left.push(tab);
  }
  for (const tab of left) {
    const o = originOf(tab.url);
    if (o !== null) take(tab, (k) => k.origins.includes(o));
  }
  return bind;
}

interface MatchWindow {
  windowId: number;
  incognito: boolean;
  pinned: readonly PinnedTabLite[];
  urls?: readonly string[];
}

/**
 * Assigns layouts to windows one-to-one. A pair qualifies when at least half the
 * window's pinned tabs find an item, so one shared site does not claim a whole layout.
 * Saved URLs break pinned-match ties and recover named windows without pins when a
 * strict majority overlaps. Ambiguous named windows stay unmatched.
 * Pinned tabs that another of the `open` windows also has cannot tell windows apart, so
 * saved URLs are compared without them. Two or more matching URLs can take priority
 * unless that assignment's own pinned evidence, or the layout's, is distinctive.
 * `blockers` compete and keep the setups they would win, but never receive one.
 */
export function matchLayouts(
  layouts: readonly WindowLayout[],
  windows: readonly MatchWindow[],
  open: readonly MatchWindow[] = windows,
  blockers: ReadonlySet<number> = new Set(),
): Map<number, Match> {
  const flat = new Map(layouts.map((l) => [l.id, flattenItems(l)]));
  const candidates: {
    windowId: number;
    layout: WindowLayout;
    bind: Map<string, number>;
    copied: ReadonlySet<string>;
    matched: readonly string[];
    overlap: number;
    distinctive: boolean;
  }[] = [];
  const urlCandidates: typeof candidates = [];
  const copiedCandidates: typeof candidates = [];
  // Windows that qualify only with their copied pins counted: rivals that never win.
  const copiedRivals: typeof candidates = [];
  const distinctiveLayouts = new Set<string>();
  const pinnedUrls = open.map((w) => ({
    ...w,
    set: new Set(w.pinned.map((t) => normalise(t.url))),
  }));
  for (const w of windows) {
    const others = pinnedUrls.filter(
      (o) => o.windowId !== w.windowId && o.incognito === w.incognito,
    );
    const copied = new Set(
      w.pinned.map((t) => normalise(t.url)).filter((url) => others.some((o) => o.set.has(url))),
    );
    const distinctivePins = new Set(
      w.pinned.filter((t) => !copied.has(normalise(t.url))).map((t) => t.id),
    );
    const own = (urls: readonly string[] = []) =>
      new Set(urls.map(normalise).filter((url) => !copied.has(url)));
    const need = Math.ceil(w.pinned.length / 2);
    for (const layout of layouts) {
      if (layout.incognito !== w.incognito) continue;
      const bind = pair(flat.get(layout.id) ?? [], w.pinned);
      const saved = own(layout.tabUrls);
      const live = own(w.urls?.slice(0, MAX_ITEMS));
      const matched = [...live].filter((url) => saved.has(url));
      const overlap = matched.length;
      // Per assignment: another setup's distinctive pin says nothing about this one.
      const distinctive = [...bind.values()].some((id) => distinctivePins.has(id));
      const c = { windowId: w.windowId, layout, bind, copied, matched, overlap, distinctive };
      const majority =
        layout.name &&
        (copied.size === 0 || overlap >= 2) &&
        overlap > Math.max(saved.size, live.size) / 2;
      if (majority && copied.size > 0) copiedCandidates.push(c);
      else if (layout.name && copied.size > 0) {
        const all = new Set(layout.tabUrls?.map(normalise));
        const open = new Set(w.urls?.slice(0, MAX_ITEMS).map(normalise));
        const hits = [...open].filter((url) => all.has(url)).length;
        if (hits > Math.max(all.size, open.size) / 2) copiedRivals.push(c);
      }
      if (bind.size > 0 && bind.size >= need) {
        candidates.push(c);
        if (distinctive) distinctiveLayouts.add(layout.id);
      } else if (majority) urlCandidates.push(c);
    }
  }
  candidates.sort(
    (a, b) =>
      b.bind.size - a.bind.size ||
      b.overlap - a.overlap ||
      b.layout.lastUsed - a.layout.lastUsed ||
      a.windowId - b.windowId,
  );

  const out = new Map<number, Match>();
  const taken = new Set<string>();
  // Compared without either window's copied pins, so a window that pins a URL scores like one
  // that only has it open.
  const assign = (c: (typeof candidates)[number]) => {
    if (!blockers.has(c.windowId)) out.set(c.windowId, { layoutId: c.layout.id, bind: c.bind });
    taken.add(c.layout.id);
  };
  const lead = (c: (typeof candidates)[number], other: (typeof candidates)[number]) =>
    c.matched.filter((url) => !other.copied.has(url)).length -
    other.matched.filter((url) => !c.copied.has(url)).length;
  // Both URL passes weigh the same contenders, so neither reserves a setup the other ties or beats.
  const urlRivals = [...copiedCandidates, ...urlCandidates, ...copiedRivals];
  // Identical evidence cannot identify a window safely; never choose a name by id or recency.
  const rivalled = (c: (typeof candidates)[number]) =>
    urlRivals.some(
      (other) =>
        (other.windowId === c.windowId) !== (other.layout.id === c.layout.id) &&
        !out.has(other.windowId) &&
        !taken.has(other.layout.id) &&
        lead(c, other) <= 0,
    );
  const copiedOnly = (c: (typeof candidates)[number]) =>
    !c.distinctive && !distinctiveLayouts.has(c.layout.id);
  const matchUrls = (from: typeof candidates) => {
    const available = from.filter((c) => !out.has(c.windowId) && !taken.has(c.layout.id));
    available.sort((a, b) => b.overlap - a.overlap);
    for (const c of available) {
      if (out.has(c.windowId) || taken.has(c.layout.id) || rivalled(c)) continue;
      assign(c);
    }
  };
  const copiedFirst = copiedCandidates.filter(copiedOnly);
  matchUrls(copiedFirst);
  for (const c of candidates) {
    if (out.has(c.windowId) || taken.has(c.layout.id)) continue;
    // Copied pins tell nothing apart, so ordinary URL evidence of a rival still counts.
    if (copiedOnly(c) && rivalled(c)) continue;
    if (
      c.layout.name &&
      c.layout.tabUrls?.length &&
      candidates.some(
        (other) =>
          other !== c &&
          !out.has(other.windowId) &&
          !taken.has(other.layout.id) &&
          other.bind.size === c.bind.size &&
          (other.windowId === c.windowId || other.layout.id === c.layout.id) &&
          // A rival that leads but sorts later lost only its copied pins to the sort.
          (lead(c, other) === 0 || (lead(c, other) < 0 && other.overlap <= c.overlap)),
      )
    )
      continue;
    assign(c);
  }
  // A rival that took a distinctive setup no longer ties the copied URL match it blocked.
  matchUrls([...copiedFirst, ...urlCandidates]);
  return out;
}
