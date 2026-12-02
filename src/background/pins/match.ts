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
  incomplete?: boolean;
}

/**
 * Assigns layouts to windows one-to-one. A pair qualifies when at least half the
 * window's pinned tabs find an item, so one shared site does not claim a whole layout.
 * Saved URLs break pinned-match ties and recover named windows without pins when a
 * strict majority overlaps. Ambiguous named windows stay unmatched.
 * Pinned tabs that another of the `open` windows also has cannot tell windows apart, so
 * saved URLs are compared without them. Two or more matching URLs can take priority
 * unless that assignment's own pinned evidence, or the layout's, is distinctive.
 * `blockers` compete and hold back the one setup they would win, but never receive it.
 * `provisional` windows (not yet due) hold their win the same way, so it releases no tie,
 * and they keep contending as fully as any unassigned window.
 */
export function matchLayouts(
  layouts: readonly WindowLayout[],
  windows: readonly MatchWindow[],
  open: readonly MatchWindow[] = windows,
  blockers: ReadonlySet<number> = new Set(),
  provisional: ReadonlySet<number> = new Set(),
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
  const uncertainLayouts = new Set<string>();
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
    const unknownPins = w.incomplete ? w.pinned.filter((t) => !t.url).length : 0;
    for (const layout of layouts) {
      if (layout.incognito !== w.incognito) continue;
      const items = flat.get(layout.id) ?? [];
      const bind = pair(items, w.pinned);
      // Unpinned URLs can only add evidence to a saved URL fingerprint.
      if (
        w.incomplete &&
        ((layout.name && layout.tabUrls?.length) ||
          (unknownPins > 0 && items.length >= need && bind.size + unknownPins >= need))
      )
        uncertainLayouts.add(layout.id);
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

  // Pin count and saved URL overlap are evidence. Recency only orders otherwise equal pins.
  const best = new Map<number, (typeof candidates)[number]>();
  const copiedTies = new Set<number>();
  for (const c of candidates) {
    const first = best.get(c.windowId) ?? c;
    best.set(c.windowId, first);
    if (!c.distinctive && c.bind.size === first.bind.size && c.overlap === first.overlap) {
      copiedTies.add(c.windowId);
    }
  }
  const priorityPins = new Set(
    candidates.filter((c) => {
      const first = best.get(c.windowId);
      return (
        c.distinctive &&
        !copiedTies.has(c.windowId) &&
        c.bind.size === first?.bind.size &&
        c.overlap === first.overlap
      );
    }),
  );
  const windowsWithPriority = new Set([...priorityPins].map((c) => c.windowId));

  const out = new Map<number, Match>();
  const taken = new Set<string>();
  // Held by blockers: no other window gets them, yet they still count in tie checks.
  const heldWindows = new Set<number>();
  const heldLayouts = new Set<string>();
  const free = (c: (typeof candidates)[number]) =>
    !out.has(c.windowId) &&
    !heldWindows.has(c.windowId) &&
    !taken.has(c.layout.id) &&
    !heldLayouts.has(c.layout.id);
  // Compared without either window's copied pins, so a window that pins a URL scores like one
  // that only has it open.
  const assign = (c: (typeof candidates)[number]) => {
    if (
      blockers.has(c.windowId) ||
      provisional.has(c.windowId) ||
      uncertainLayouts.has(c.layout.id)
    ) {
      heldWindows.add(c.windowId);
      heldLayouts.add(c.layout.id);
    } else {
      out.set(c.windowId, { layoutId: c.layout.id, bind: c.bind });
      taken.add(c.layout.id);
    }
  };
  const lead = (c: (typeof candidates)[number], other: (typeof candidates)[number]) =>
    c.matched.filter((url) => !other.copied.has(url)).length -
    other.matched.filter((url) => !c.copied.has(url)).length;
  // An open rival with at least c's evidence. A blocker that holds its setup wins nothing
  // more, so it keeps only exact ties; a provisional hold may still be lost, so it keeps all.
  const contends = (c: (typeof candidates)[number], other: (typeof candidates)[number]) =>
    !out.has(other.windowId) &&
    !taken.has(other.layout.id) &&
    (heldWindows.has(other.windowId) && blockers.has(other.windowId)
      ? lead(c, other) === 0
      : lead(c, other) <= 0);
  // Both URL passes weigh the same contenders, so neither reserves a setup the other ties or beats.
  const urlRivals = [...copiedCandidates, ...urlCandidates, ...copiedRivals];
  // Identical evidence cannot identify a window safely; never choose a name by id or recency.
  const rivalled = (c: (typeof candidates)[number]) =>
    urlRivals.some(
      (other) =>
        (other.windowId === c.windowId) !== (other.layout.id === c.layout.id) && contends(c, other),
    );
  const copiedOnly = (c: (typeof candidates)[number]) =>
    !c.distinctive && !distinctiveLayouts.has(c.layout.id);
  const matchUrls = (from: typeof candidates) => {
    const available = from.filter(free);
    available.sort((a, b) => b.overlap - a.overlap);
    for (const c of available) {
      if (!free(c) || rivalled(c)) continue;
      assign(c);
    }
  };
  const copiedFirst = copiedCandidates.filter(copiedOnly);
  const deferred = copiedFirst.filter((c) => windowsWithPriority.has(c.windowId));
  matchUrls(copiedFirst.filter((c) => !windowsWithPriority.has(c.windowId)));
  for (const c of candidates) {
    if (!free(c)) continue;
    // Copied pins tell nothing apart, so ordinary URL evidence of a rival still counts.
    if (!c.distinctive && rivalled(c)) continue;
    // A URL match waits only for the pin assignments that carry the priority.
    if (
      !priorityPins.has(c) &&
      deferred.some((url) => url.windowId === c.windowId && free(url) && !rivalled(url))
    )
      continue;
    if (
      c.layout.name &&
      c.layout.tabUrls?.length &&
      candidates.some(
        (other) =>
          other !== c &&
          other.bind.size === c.bind.size &&
          (other.windowId === c.windowId || other.layout.id === c.layout.id) &&
          // Even a rival that sorted earlier but was skipped as tied still outranks c.
          contends(c, other),
      )
    )
      continue;
    assign(c);
  }
  // A rival that took a distinctive setup no longer ties the copied URL match it blocked.
  matchUrls([...copiedFirst, ...urlCandidates]);
  return out;
}
