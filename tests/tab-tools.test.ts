import { expect, it } from 'vitest';
import {
  canMoveToEdge,
  duplicateTabIds,
  edgeMoveSteps,
  isBookmarkableUrl,
  sortMoves,
  type ToolTab,
} from '../src/background/tab-tools';

const t = (id: number, url: string, more: Partial<ToolTab> = {}): ToolTab => ({
  id,
  index: id,
  url,
  title: url,
  pinned: false,
  active: false,
  groupId: -1,
  ...more,
});

it('closes duplicates, keeping the active, then pinned, then leftmost copy', () => {
  const tabs = [
    t(0, 'https://a.com/x'),
    t(1, 'https://a.com/x#part'),
    t(2, 'https://a.com/x', { active: true }),
    t(3, 'https://b.com', { pinned: true }),
    t(4, 'https://b.com'),
    t(5, 'https://c.com'),
    t(6, 'https://c.com'),
    t(7, 'chrome://newtab/'),
    t(8, 'chrome://newtab/'),
  ];
  expect(duplicateTabIds(tabs)).toEqual([0, 1, 4, 6]);
  // Tab-scoped deduplication keeps clicked/selected tabs (even over an active unselected copy)
  // and never closes pinned tabs.
  expect(duplicateTabIds(tabs, [4])).toEqual([]);
  expect(duplicateTabIds(tabs, [3])).toEqual([4]);
  expect(duplicateTabIds(tabs, [0, 5])).toEqual([1, 2, 6]);
});

/** Applies the moves like Chrome does, returning the ids in strip order. */
function apply(tabs: ToolTab[], moves: { id: number; index: number }[]): number[] {
  const order = [...tabs].sort((a, b) => a.index - b.index).map((x) => x.id as number);
  for (const m of moves) {
    order.splice(order.indexOf(m.id), 1);
    order.splice(m.index, 0, m.id);
  }
  return order;
}

it('sorts each run of same-group tabs without crossing group or pinned boundaries', () => {
  const tabs = [
    t(0, 'https://z.com', { pinned: true }),
    t(1, 'https://c.com'),
    t(2, 'https://a.com'),
    t(3, 'https://y.com', { groupId: 9 }),
    t(4, 'https://b.com', { groupId: 9 }),
    t(5, 'https://e.com'),
    t(6, 'https://d.com'),
  ];
  expect(apply(tabs, sortMoves(tabs, 'site'))).toEqual([0, 2, 1, 4, 3, 6, 5]);
  expect(apply(tabs, sortMoves(tabs, 'site', 9))).toEqual([0, 1, 2, 4, 3, 5, 6]);
});

it('sorts by title and by most recently used', () => {
  const tabs = [
    t(0, 'u', { title: 'beta', lastAccessed: 1 }),
    t(1, 'u', { title: 'Alpha', lastAccessed: 3 }),
    t(2, 'u', { title: 'gamma', lastAccessed: 2 }),
  ];
  expect(apply(tabs, sortMoves(tabs, 'title'))).toEqual([1, 0, 2]);
  expect(apply(tabs, sortMoves(tabs, 'recent'))).toEqual([1, 2, 0]);
});

it('recognises bookmarkable URLs and skips blank or browser-internal pages', () => {
  expect(isBookmarkableUrl('https://example.com/a')).toBe(true);
  expect(isBookmarkableUrl('http://localhost:3000/')).toBe(true);
  expect(isBookmarkableUrl('about:newtab')).toBe(false);
  expect(isBookmarkableUrl('about:blank')).toBe(false);
  expect(isBookmarkableUrl('moz-extension://id/sidepanel.html')).toBe(false);
  expect(isBookmarkableUrl(undefined)).toBe(false);
});

it('plans edge moves within pinned and unpinned sections while preserving order', () => {
  const tabs = [
    t(0, 'https://p0.test', { pinned: true }),
    t(1, 'https://p1.test', { pinned: true }),
    t(2, 'https://a.test'),
    t(3, 'https://b.test'),
    t(4, 'https://c.test'),
  ];
  const applyEdge = (moves: { id: number; index: number }[]) => {
    const order = tabs.map((x) => x.id as number);
    for (const m of moves) {
      order.splice(order.indexOf(m.id), 1);
      order.splice(m.index < 0 ? order.length : m.index, 0, m.id);
    }
    return order;
  };
  expect(
    canMoveToEdge(
      tabs as { id: number; pinned: boolean }[],
      [tabs[2] as { id: number; pinned: boolean }],
      'start',
    ),
  ).toBe(false);
  expect(
    canMoveToEdge(
      tabs as { id: number; pinned: boolean }[],
      [tabs[4] as { id: number; pinned: boolean }],
      'end',
    ),
  ).toBe(false);
  expect(
    canMoveToEdge(
      tabs as { id: number; pinned: boolean }[],
      [tabs[3] as { id: number; pinned: boolean }],
      'start',
    ),
  ).toBe(true);
  expect(applyEdge(edgeMoveSteps(tabs, [3, 4], 'start'))).toEqual([0, 1, 3, 4, 2]);
  expect(applyEdge(edgeMoveSteps(tabs, [2, 3], 'end'))).toEqual([0, 1, 4, 2, 3]);
  expect(applyEdge(edgeMoveSteps(tabs, [1], 'start'))).toEqual([1, 0, 2, 3, 4]);
  expect(applyEdge(edgeMoveSteps(tabs, [0], 'end'))).toEqual([1, 0, 2, 3, 4]);
});

it('deduplicates fragments only within the same Firefox container', () => {
  const tabs = [
    t(1, 'https://a.test/#one', { cookieStoreId: 'firefox-container-1' }),
    t(2, 'https://a.test/#two', { cookieStoreId: 'firefox-container-1' }),
    t(3, 'https://a.test/#one', { cookieStoreId: 'firefox-container-2' }),
    t(4, 'https://a.test/#one', { cookieStoreId: 'firefox-default' }),
  ];
  expect(duplicateTabIds(tabs)).toEqual([2]);
  expect(duplicateTabIds(tabs, [2])).toEqual([1]);
  expect(duplicateTabIds(tabs, [3])).toEqual([]);
});
