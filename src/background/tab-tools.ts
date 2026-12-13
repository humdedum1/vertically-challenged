import { isNewTabUrl } from '../shared/browser-urls';
export interface ToolTab {
  id?: number;
  index: number;
  url?: string;
  pendingUrl?: string;
  cookieStoreId?: string;
  title?: string;
  pinned: boolean;
  active: boolean;
  groupId: number;
  lastAccessed?: number;
}

export type SortKey = 'site' | 'title' | 'recent';

export function isMissingTabError(err: unknown): boolean {
  return err instanceof Error && /^Invalid tab ID: \d+$/.test(err.message);
}

/** The URL without its #fragment, so in-page anchors of one page count as duplicates. */
const pageOf = (t: ToolTab): string => (t.pendingUrl || t.url || '').replace(/#.*$/, '');

/** A page is a duplicate only within the same Firefox container. */
function duplicateKey(tab: ToolTab): string {
  const page = pageOf(tab);
  if (!page || isNewTabUrl(page) || page === 'about:blank') return '';
  return JSON.stringify([tab.cookieStoreId ?? '', page]);
}

/**
 * Tabs to close so each page is open once. The kept copy is the active tab, else a pinned
 * one, else the leftmost; pinned tabs are never closed. Blank pages aren't duplicates.
 * When `onlyForIds` is given, only pages matching those tabs are deduplicated and every
 * supplied tab id is excluded from removal so clicked/selected tabs always survive.
 */
export function duplicateTabIds(
  tabs: readonly ToolTab[],
  onlyForIds?: readonly number[],
): number[] {
  if (onlyForIds) {
    const selected = new Set(onlyForIds);
    const allowedPages = new Set(
      tabs
        .filter((t) => t.id !== undefined && selected.has(t.id))
        .map(duplicateKey)
        .filter(Boolean),
    );
    return tabs
      .filter(
        (t) =>
          t.id !== undefined &&
          !t.pinned &&
          !selected.has(t.id) &&
          allowedPages.has(duplicateKey(t)),
      )
      .map((t) => t.id as number);
  }
  const keep = new Map<string, ToolTab>();
  const rank = (t: ToolTab) => (t.active ? 0 : t.pinned ? 1 : 2);
  for (const t of [...tabs].sort((a, b) => rank(a) - rank(b) || a.index - b.index)) {
    const key = duplicateKey(t);
    if (key && !keep.has(key)) keep.set(key, t);
  }
  const kept = new Set(keep.values());
  return tabs
    .filter((t) => t.id !== undefined && !t.pinned && !kept.has(t) && keep.has(duplicateKey(t)))
    .map((t) => t.id as number);
}

function siteKey(t: ToolTab): string {
  try {
    const u = new URL(pageOf(t));
    return u.hostname.replace(/^www\./, '') + u.pathname;
  } catch {
    return `~${pageOf(t)}`;
  }
}

/**
 * `tabs.move` calls that sort each run of neighbouring tabs that share a group (or are all
 * ungrouped), so sorting never moves a tab into or out of a group. Pinned tabs stay put.
 * `onlyGroup` limits it to one group. Apply the moves in order.
 */
export function sortMoves(
  tabs: readonly ToolTab[],
  by: SortKey,
  onlyGroup?: number,
): { id: number; index: number }[] {
  const ordered = [...tabs].sort((a, b) => a.index - b.index);
  const runs: ToolTab[][] = [];
  for (const t of ordered) {
    if (t.pinned || t.id === undefined) continue;
    if (onlyGroup !== undefined && t.groupId !== onlyGroup) continue;
    const run = runs.at(-1);
    const prev = run?.at(-1);
    if (run && prev && prev.groupId === t.groupId && prev.index === t.index - 1) run.push(t);
    else runs.push([t]);
  }
  const cmp = (a: ToolTab, b: ToolTab): number => {
    if (by === 'recent') return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
    const ka = by === 'site' ? siteKey(a) : (a.title ?? '').toLocaleLowerCase();
    const kb = by === 'site' ? siteKey(b) : (b.title ?? '').toLocaleLowerCase();
    return ka.localeCompare(kb);
  };
  const moves: { id: number; index: number }[] = [];
  for (const run of runs) {
    const start = run[0]?.index ?? 0;
    const sorted = [...run].sort((a, b) => cmp(a, b) || a.index - b.index);
    sorted.forEach((t, i) => {
      if (t !== run[i]) moves.push({ id: t.id as number, index: start + i });
    });
  }
  return moves;
}

/** Whether a tab URL can be saved as a browser bookmark. */
export function isBookmarkableUrl(url: string | undefined): boolean {
  if (!url || isNewTabUrl(url) || url === 'about:blank') return false;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:' || protocol === 'ftp:';
  } catch {
    return false;
  }
}

export type Edge = 'start' | 'end';

/**
 * Whether moving `selected` to the start or end of their section (pinned or unpinned)
 * would change any tab's position.
 */
export function canMoveToEdge(
  allTabs: readonly { id: number; pinned: boolean }[],
  selected: readonly { id: number; pinned: boolean }[],
  edge: Edge,
): boolean {
  if (selected.length === 0) return false;
  const chosen = new Set(selected.map((t) => t.id));
  for (const pinned of [true, false]) {
    const section = allTabs.filter((t) => t.pinned === pinned);
    const count = section.filter((t) => chosen.has(t.id)).length;
    if (count === 0 || count === section.length) continue;
    const edgeSlice = edge === 'start' ? section.slice(0, count) : section.slice(-count);
    if (!edgeSlice.every((t) => chosen.has(t.id))) return true;
  }
  return false;
}

/**
 * Sequential `tabs.move` calls to move `selectedIds` to the start or end of their section
 * (pinned or unpinned) within one window while preserving their relative order.
 */
export function edgeMoveSteps(
  tabs: readonly Pick<ToolTab, 'id' | 'index' | 'pinned'>[],
  selectedIds: readonly number[],
  edge: Edge,
): { id: number; index: number }[] {
  const chosen = new Set(selectedIds);
  const ordered = [...tabs]
    .filter(
      (t): t is Pick<ToolTab, 'id' | 'index' | 'pinned'> & { id: number } => t.id !== undefined,
    )
    .sort((a, b) => a.index - b.index);
  const pinnedCount = ordered.filter((t) => t.pinned).length;
  const moves: { id: number; index: number }[] = [];

  for (const pinned of [true, false]) {
    const picked = ordered.filter((t) => t.pinned === pinned && chosen.has(t.id));
    if (picked.length === 0) continue;
    if (edge === 'start') {
      const targetIndex = pinned ? 0 : pinnedCount;
      // Moving in reverse order to the same start index preserves relative order.
      for (const t of [...picked].reverse()) {
        moves.push({ id: t.id, index: targetIndex });
      }
    } else {
      const targetIndex = pinned ? pinnedCount - 1 : -1;
      // Moving in forward order to the section's end preserves relative order.
      for (const t of picked) {
        moves.push({ id: t.id, index: targetIndex });
      }
    }
  }
  return moves;
}
