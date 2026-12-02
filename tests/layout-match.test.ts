import { describe, expect, it } from 'vitest';
import { matchLayouts } from '../src/background/pins/match';
import { emptyLayout, type PinItem, type WindowLayout } from '../src/shared/layout';

let n = 0;
const item = (url: string, over: Partial<PinItem> = {}): PinItem => ({
  kind: 'item',
  id: `i${++n}`,
  homeUrl: url,
  lastUrl: url,
  title: '',
  tabId: null,
  ...over,
});

const layout = (id: string, items: PinItem[], over: Partial<WindowLayout> = {}): WindowLayout => ({
  id,
  name: null,
  essentials: [],
  pinned: items,
  collapsed: [],
  incognito: false,
  lastUsed: 0,
  ...over,
});

const tabs = (...urls: string[]) => urls.map((url, i) => ({ id: 100 + i, url, title: '' }));
const win = (windowId: number, pinned: ReturnType<typeof tabs>, incognito = false) => ({
  windowId,
  incognito,
  pinned,
});

describe('matchLayouts', () => {
  it('binds exact URL matches in order', () => {
    const a = item('https://a.com/');
    const b = item('https://b.com/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [win(1, tabs('https://b.com/', 'https://a.com/'))],
    );
    expect(m.get(1)?.layoutId).toBe('l1');
    expect([...(m.get(1)?.bind ?? [])]).toEqual([
      [b.id, 100],
      [a.id, 101],
    ]);
  });

  it('binds two identical items to two distinct tabs', () => {
    const a = item('https://mail.google.com/mail/u/0/');
    const b = item('https://mail.google.com/mail/u/0/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [win(1, tabs('https://mail.google.com/mail/u/0/', 'https://mail.google.com/mail/u/0/'))],
    );
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
    expect(m.get(1)?.bind.get(b.id)).toBe(101);
  });

  it('ignores the hash when comparing', () => {
    const a = item('https://a.com/x');
    const m = matchLayouts([layout('l1', [a])], [win(1, tabs('https://a.com/x#top'))]);
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
  });

  it('falls back to the same origin', () => {
    const a = item('https://a.com/home');
    const m = matchLayouts([layout('l1', [a])], [win(1, tabs('https://a.com/x'))]);
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
  });

  it('matches lastUrl as well as homeUrl', () => {
    const a = item('https://a.com/home', { lastUrl: 'https://a.com/last' });
    const m = matchLayouts([layout('l1', [a])], [win(1, tabs('https://a.com/last'))]);
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
  });

  it('leaves a window below half unmatched', () => {
    const a = item('https://a.com/');
    const m = matchLayouts(
      [layout('l1', [a])],
      [win(1, tabs('https://a.com/', 'https://x.com/', 'https://y.com/', 'https://z.com/'))],
    );
    expect(m.size).toBe(0);
  });

  it('matches at exactly half', () => {
    const a = item('https://a.com/');
    const b = item('https://b.com/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [win(1, tabs('https://a.com/', 'https://x.com/'))],
    );
    expect([...(m.get(1)?.bind ?? [])]).toEqual([[a.id, 100]]);
  });

  it('gives a contested layout to the higher score', () => {
    const a = item('https://a.com/');
    const b = item('https://b.com/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [
        win(1, tabs('https://a.com/', 'https://x.com/')),
        win(2, tabs('https://a.com/', 'https://b.com/')),
      ],
    );
    expect(m.get(2)?.layoutId).toBe('l1');
    expect(m.has(1)).toBe(false);
  });

  it('breaks score ties by most recent lastUsed', () => {
    const l1 = layout('l1', [item('https://a.com/')], { lastUsed: 1 });
    const l2 = layout('l2', [item('https://a.com/')], { lastUsed: 2 });
    const m = matchLayouts([l1, l2], [win(1, tabs('https://a.com/'))]);
    expect(m.get(1)?.layoutId).toBe('l2');
  });

  it('leaves an empty pinned list unmatched', () => {
    expect(matchLayouts([layout('l1', [item('https://a.com/')])], [win(1, [])]).size).toBe(0);
  });

  it('never matches across incognito', () => {
    const l = layout('l1', [item('https://a.com/')]);
    expect(matchLayouts([l], [win(1, tabs('https://a.com/'), true)]).size).toBe(0);
    const li = layout('l2', [item('https://a.com/')], { incognito: true });
    expect(matchLayouts([li], [win(1, tabs('https://a.com/'))]).size).toBe(0);
    expect(matchLayouts([li], [win(1, tabs('https://a.com/'), true)]).get(1)?.layoutId).toBe('l2');
  });

  it('compares unparseable URLs as raw strings with no origin', () => {
    const a = item('weird', { lastUrl: 'weird' });
    expect(
      matchLayouts([layout('l1', [a])], [win(1, tabs('weird'))])
        .get(1)
        ?.bind.get(a.id),
    ).toBe(100);
    const b = item('weird-a', { lastUrl: 'weird-a' });
    expect(matchLayouts([layout('l1', [b])], [win(1, tabs('weird-b'))]).size).toBe(0);
  });
});

describe('named window restart matching', () => {
  const named = (id: string, urls: string[]) => layout(id, [], { name: id, tabUrls: urls });
  const restored = (windowId: number, urls: string[]) => ({ ...win(windowId, []), urls });

  it('recovers names without pinned tabs despite changed ids and tab order', () => {
    const matches = matchLayouts(
      [
        named('Work', ['https://work.test/a', 'https://work.test/b#old']),
        named('Home', ['https://home.test/']),
      ],
      [
        restored(8, ['https://home.test/']),
        restored(7, ['https://work.test/b#new', 'https://work.test/a']),
      ],
    );
    expect(matches.get(7)?.layoutId).toBe('Work');
    expect(matches.get(8)?.layoutId).toBe('Home');
    expect(matches.get(7)?.bind.size).toBe(0);
  });

  it('does not guess between identical windows or saved names', () => {
    expect(
      matchLayouts(
        [named('Work', ['https://same.test/']), named('Home', ['https://same.test/'])],
        [restored(7, ['https://same.test/'])],
      ).size,
    ).toBe(0);
    expect(
      matchLayouts(
        [named('Work', ['https://same.test/'])],
        [restored(7, ['https://same.test/']), restored(8, ['https://same.test/'])],
      ).size,
    ).toBe(0);
  });

  it('does not match unrelated windows through one shared page', () => {
    expect(
      matchLayouts(
        [named('Work', ['https://shared.test/', 'https://work.test/a', 'https://work.test/b'])],
        [restored(7, ['https://shared.test/', 'https://home.test/a', 'https://home.test/b'])],
      ).size,
    ).toBe(0);
  });

  it('never restores a normal window name into an incognito window', () => {
    expect(
      matchLayouts(
        [named('Work', ['https://work.test/'])],
        [{ ...restored(7, ['https://work.test/']), incognito: true }],
      ).size,
    ).toBe(0);
  });

  it('uses regular tabs to distinguish windows sharing pinned sites', () => {
    const matches = matchLayouts(
      [
        layout('Work', [item('https://shared.test/')], {
          name: 'Work',
          tabUrls: ['https://work.test/'],
        }),
        layout('Home', [item('https://shared.test/')], {
          name: 'Home',
          tabUrls: ['https://home.test/'],
        }),
      ],
      [
        { ...win(7, tabs('https://shared.test/')), urls: ['https://home.test/'] },
        { ...win(8, tabs('https://shared.test/')), urls: ['https://work.test/'] },
      ],
    );
    expect(matches.get(7)?.layoutId).toBe('Home');
    expect(matches.get(8)?.layoutId).toBe('Work');
  });

  it.each([true, false])(
    'keeps distinctive pin matches when one pin is shared (work has its own pins: %s)',
    (distinctWork) => {
      const mail = 'https://mail.test/';
      const work = distinctWork ? [mail, 'https://work1.test/', 'https://work2.test/'] : [mail];
      const home = [mail, 'https://home1.test/', 'https://home2.test/'];
      const docs = ['https://docs.test/a', 'https://docs.test/b', 'https://docs.test/c'];
      const matches = matchLayouts(
        [
          layout(
            'Work',
            work.map((url) => item(url)),
            { name: 'Work', tabUrls: work },
          ),
          layout(
            'Home',
            home.map((url) => item(url)),
            { name: 'Home', tabUrls: [...home, ...docs] },
          ),
        ],
        [
          { ...win(1, tabs(...work)), urls: [...work, ...docs] },
          { ...win(2, tabs(...home)), urls: [...home, 'https://new-home.test/'] },
        ],
      );
      expect(matches.get(1)?.layoutId).toBe('Work');
      expect(matches.get(2)?.layoutId).toBe('Home');
    },
  );
});

it('does not swap named layouts with identical pinned and regular tabs', () => {
  const urls = ['https://shared.test/'];
  const named = (id: string) =>
    layout(id, [item('https://shared.test/')], { name: id, tabUrls: urls });
  const matches = matchLayouts(
    [named('Work'), named('Home')],
    [{ ...win(7, tabs(...urls)), urls }],
  );
  expect(matches.size).toBe(0);
});

it('recovers overlapping named windows once the stronger match is assigned', () => {
  const a = 'https://a.test/';
  const b = 'https://b.test/';
  const c = 'https://c.test/';
  const matches = matchLayouts(
    [
      layout('Work', [], { name: 'Work', tabUrls: [a, b, c] }),
      layout('Home', [], { name: 'Home', tabUrls: [a, b] }),
    ],
    [
      { ...win(7, []), urls: [a, b, c] },
      { ...win(8, []), urls: [a, b] },
    ],
  );
  expect(matches.get(7)?.layoutId).toBe('Work');
  expect(matches.get(8)?.layoutId).toBe('Home');
});

describe('pinned tabs copied into every window', () => {
  const own = (name: string, count: number) =>
    Array.from({ length: count }, (_, i) => `https://${name}.example.test/${i}`);
  // 17 pins now shown by every window; before the copying each window had its own part.
  const workPins = own('work-pin', 11);
  const homePins = own('home-pin', 6);
  const all = [...workPins, ...homePins];
  const saved = (id: string, pins: string[], urls: string[], over: Partial<WindowLayout> = {}) =>
    layout(
      id,
      pins.map((url) => item(url)),
      { name: id, tabUrls: [...pins, ...urls], ...over },
    );
  const open = (windowId: number, urls: string[], incognito = false) => ({
    ...win(windowId, tabs(...all), incognito),
    urls: [...all, ...urls],
  });
  const work = own('work', 5);
  const home = own('home', 4);
  const play = own('play', 5);
  const ids = (m: ReturnType<typeof matchLayouts>) =>
    Object.fromEntries([...m].map(([w, x]) => [w, x.layoutId]));

  it('returns every name by the tabs that only one window has', () => {
    const m = matchLayouts(
      [
        saved('Work', workPins, work),
        saved('Home', homePins, home),
        saved('Play', [], play),
        // Old duplicate binding at least half of the pins of any window.
        saved('Stale', all.slice(0, 9), own('stale', 5), { lastUsed: 99 }),
      ],
      [open(1, home), open(2, play), open(3, work)],
    );
    expect(ids(m)).toEqual({ 1: 'Home', 2: 'Play', 3: 'Work' });
    expect(m.get(3)?.bind.size).toBe(11);
    expect(m.get(1)?.bind.size).toBe(6);
    expect(m.get(2)?.bind.size).toBe(0);
  });

  it('compares with open windows that are not being matched', () => {
    const late = open(1, home);
    const m = matchLayouts(
      [saved('Home', homePins, home), saved('Stale', all, own('stale', 5), { lastUsed: 99 })],
      [late],
      [late, open(2, work)],
    );
    expect(ids(m)).toEqual({ 1: 'Home' });
  });

  it('does not guess a name when the own tabs fit two windows', () => {
    const m = matchLayouts(
      [saved('Home', homePins, home)],
      [open(1, home), open(2, home), open(3, work)],
    );
    expect(m.size).toBe(0);
  });

  it('needs more than one own tab to overrule the pinned tabs', () => {
    const m = matchLayouts(
      [saved('Pins', all, own('pins', 3)), saved('One', [], own('one', 1))],
      [open(1, own('one', 1))],
      [open(1, own('one', 1)), open(2, work)],
    );
    expect(ids(m)).toEqual({ 1: 'Pins' });
  });

  it('does not claim a stale name through one URL when there is no pinned match', () => {
    const m = matchLayouts(
      [saved('Stale', [], own('one', 1))],
      [open(1, own('one', 1)), open(2, work)],
    );
    expect(m.size).toBe(0);
  });

  it('never treats a pin as copied across the incognito boundary', () => {
    const layouts = [saved('Pins', all, []), saved('Home', [], home)];
    const m = matchLayouts(layouts, [open(1, home)], [open(1, home), open(2, work, true)]);
    expect(ids(m)).toEqual({ 1: 'Pins' });
    expect(
      ids(matchLayouts(layouts, [open(1, home, true)], [open(1, home, true), open(2, work)])),
    ).toEqual({});
  });
});

it.each([false, true])('compares URL evidence across copied pins and no pins (tie=%s)', (tie) => {
  const url = (path: string) => `https://fixture.test/${path}`;
  const shared = url('shared');
  const docs = ['a', 'b', 'c'].map(url);
  const fingerprint = tie ? docs.slice(0, 2) : [shared, ...docs];
  const saved = { ...emptyLayout(false), name: 'Work', tabUrls: fingerprint };
  const windows = [
    {
      windowId: 1,
      incognito: false,
      pinned: [{ id: 10, url: shared, title: 'Shared' }],
      urls: [shared, ...docs.slice(0, 2)],
    },
    { windowId: 2, incognito: false, pinned: [], urls: fingerprint },
    {
      windowId: 3,
      incognito: false,
      pinned: [{ id: 30, url: shared, title: 'Shared' }],
      urls: [shared],
    },
  ];
  expect([...matchLayouts([saved], windows).keys()]).toEqual(tie ? [] : [2]);
});

describe('PR 48 round 3: ordinary URL evidence against copied pins', () => {
  const shared = 'https://shared.test/';
  const distinctive = 'https://distinct.test/';
  const docs = ['https://docs.test/a', 'https://docs.test/b', 'https://docs.test/c'];
  const candidate = (id: number, urls: string[], ...pins: string[]) => ({
    ...win(id, tabs(...pins)),
    urls: [...pins, ...urls],
  });
  it.each([2, 3])('keeps copied pins from overruling %i ordinary URL matches', (count) => {
    const saved = layout('Work', [item(shared)], { name: 'Work', tabUrls: docs.slice(0, count) });
    const a = candidate(1, docs.slice(0, 2), shared);
    const b = candidate(2, docs.slice(0, count));
    const c = candidate(3, [], shared);
    const m = matchLayouts([saved], [a, b], [a, b, c]);
    expect([...m.keys()]).toEqual(count === 2 ? [] : [2]);
  });

  it('does not drop a copied URL match once its rival takes a distinctive pinned layout', () => {
    const more = 'https://more.test/';
    const third = 'https://third.test/';
    const wanted = layout('Wanted', [item(shared), item(more)], {
      name: 'Wanted',
      tabUrls: docs.slice(0, 2),
    });
    const old = layout('Stale', [item(shared), item(more), item(third)]);
    const pinned = layout('Distinctive', [item(distinctive)]);
    const a = candidate(1, docs.slice(0, 2), shared, more, third);
    const b = candidate(2, docs.slice(0, 2), distinctive);
    const open = candidate(3, [], shared, more, third);
    const m = matchLayouts([wanted, old, pinned], [a, b], [a, b, open]);
    expect(m.get(2)?.layoutId).toBe('Distinctive');
    expect(m.get(1)?.layoutId).toBe('Wanted');
  });
});

it('does not break a tie by counting a repeated pinned URL only for the pinless rival', () => {
  const shared = 'https://shared.test/';
  const docs = ['https://docs.test/a', 'https://docs.test/b'];
  const saved = layout('Work', [item(shared)], { name: 'Work', tabUrls: [shared, ...docs] });
  const first = { ...win(1, tabs(shared)), urls: [shared, ...docs] };
  const other = { ...win(2, []), urls: [shared, ...docs] };
  const witness = { ...win(3, tabs(shared)), urls: [shared] };
  const m = matchLayouts([saved], [first, other], [first, other, witness]);
  expect(m.size).toBe(0);
});

describe('PR 48 round 5: URLs that are pinned in other windows', () => {
  const shared = 'https://shared.test/';
  const docs = ['https://docs.test/a', 'https://docs.test/b'];
  const other = 'https://docs.test/other';
  const witnesses = [9, 10].map((id) => ({ ...win(id, tabs(shared)), urls: [shared] }));
  const saved = (...pins: string[]) =>
    layout(
      'Work',
      pins.map((url) => item(url)),
      { name: 'Work', tabUrls: [shared, ...docs] },
    );
  const ids = (l: WindowLayout, ws: Parameters<typeof matchLayouts>[1]) => [
    ...matchLayouts([l], ws, [...ws, ...witnesses]).keys(),
  ];

  it.each([0, 1])('counts them as ordinary evidence between two pinless rivals (order %i)', (o) => {
    const strong = { ...win(7, []), urls: [shared, ...docs] };
    const weak = { ...win(8, []), urls: [other, ...docs] };
    expect(ids(saved(), o ? [weak, strong] : [strong, weak])).toEqual([7]);
  });

  it('counts them as ordinary evidence between two windows with equal pins of their own', () => {
    const pin = 'https://pin.test/';
    const strong = { ...win(7, tabs('https://pin.test/one')), urls: [pin, shared, ...docs] };
    const weak = { ...win(8, tabs('https://pin.test/two')), urls: [pin, other, ...docs] };
    expect(ids(saved(pin), [weak, strong])).toEqual([7]);
  });

  it.each([false, true])(
    'never ranks a window that pins them below one that only has them open (pinned rival: %s)',
    (pinnedRival) => {
      const pin = 'https://pin.test/';
      const copier = { ...win(7, tabs(shared)), urls: [shared, ...docs] };
      const rival = {
        ...win(8, tabs(...(pinnedRival ? [pin] : []))),
        urls: [shared, ...docs, ...(pinnedRival ? [pin] : [])],
      };
      expect(ids(saved(shared), [copier, rival])).not.toContain(8);
      // A third ordinary match is decisive whichever window has it.
      const more = 'https://docs.test/c';
      const wide = { ...saved(shared), tabUrls: [shared, ...docs, more] };
      const stronger = { ...copier, urls: [...copier.urls, more] };
      expect(ids(wide, [stronger, rival])).toEqual([7]);
    },
  );

  it('lets more ordinary evidence beat a copied URL between equally pinned windows', () => {
    const pin = 'https://pin.test/';
    const more = 'https://docs.test/c';
    const wide = { ...saved(shared, pin), tabUrls: [shared, ...docs, more] };
    const first = { ...win(6, tabs(pin)), urls: [pin, shared, ...docs] };
    const stronger = { ...win(7, tabs(shared)), urls: [shared, ...docs, more] };
    expect(ids(wide, [first, stronger])).toEqual([7]);
  });

  it('keeps counting a matching URL a window has open although others pin it', () => {
    const copied = 'https://copied.test/';
    const l = layout('Work', [], { name: 'Work', tabUrls: [copied, shared, docs[0] as string] });
    const w = { ...win(7, tabs(copied)), urls: [copied, shared, docs[0] as string] };
    const also = { ...win(8, tabs(copied)), urls: [copied] };
    expect(ids(l, [w, also])).toEqual([7]);
  });
});

it.each([
  [1, 0],
  [2, 2],
])('leaves identical ordinary evidence ambiguous (%i matches and %i extras)', (matches, extras) => {
  const urls = (label: string, count: number) =>
    Array.from({ length: count }, (_, i) => `https://fixture.test/${label}-${i}`);
  const shared = 'https://shared.test/';
  const docs = urls('match', matches);
  const live = [shared, ...docs, ...urls('extra', extras)];
  const saved = { ...emptyLayout(false), name: 'Work', tabUrls: [shared, ...docs] };
  const copier = {
    windowId: 7,
    incognito: false,
    urls: live,
    pinned: [{ id: 70, url: shared, title: 'Shared' }],
  };
  const pinless = { windowId: 8, incognito: false, urls: live, pinned: [] };
  const witness = {
    ...copier,
    windowId: 9,
    urls: [shared],
    pinned: [{ id: 90, url: shared, title: 'Shared' }],
  };
  const actual = matchLayouts([saved], [copier, pinless], [copier, pinless, witness]);
  expect([...actual.keys()]).toEqual([]);
});

it('does not let another setup with a distinctive pin hand a named window to copied pins', () => {
  const [p, q, r, d] = [
    'https://p.test/',
    'https://q.test/',
    'https://r.test/',
    'https://d.test/',
  ] as const;
  const docs = ['https://docs.test/a', 'https://docs.test/b'];
  const work = layout('Work', [], { name: 'Work', tabUrls: docs });
  const copies = layout('Copies', [item(p), item(q), item(r)]);
  const other = layout('Other', [item(p), item(d)]);
  const w1 = { ...win(1, tabs(p, q, r, d)), urls: [p, q, r, d, ...docs] };
  const w2 = { ...win(2, tabs(p, q, r)), urls: [p, q, r] };
  for (const layouts of [
    [work, copies],
    [work, copies, other],
  ]) {
    expect(matchLayouts(layouts, [w1], [w1, w2]).get(1)?.layoutId).toBe('Work');
  }
});

describe('PR 48 round 7 review cases', () => {
  it('keeps a window whose best pinned match is distinctive from a copied URL match', () => {
    const p = 'https://shared.test/';
    const d1 = 'https://staple1.test/';
    const d2 = 'https://staple2.test/';
    const docs = ['https://docs.test/a', 'https://docs.test/b', 'https://docs.test/c'];
    const myStaples = layout('MyStaples', [item(p), item(d1), item(d2)]);
    const oldNamed = layout('OldNamed', [], { name: 'OldNamed', tabUrls: docs });
    const w1 = { ...win(1, tabs(p, d1, d2)), urls: [p, d1, d2, ...docs] };
    const w2 = { ...win(2, tabs(p)), urls: [p] };
    expect(matchLayouts([myStaples, oldNamed], [w1], [w1, w2]).get(1)?.layoutId).toBe('MyStaples');
  });

  describe('a timed-out blocker holds back only the one setup it would win', () => {
    const d = 'https://distinct.test/';
    const alpha = layout('Alpha', [item(d)]);
    const beta = layout('Beta', [], {
      name: 'Beta',
      tabUrls: ['https://u.test/x', 'https://u.test/b', 'https://u.test/b2'],
    });
    const wrong = layout('Wrong', [], {
      name: 'Wrong',
      tabUrls: ['https://u.test/x', 'https://u.test/c'],
    });
    const w7 = {
      ...win(7, tabs(d)),
      urls: [d, 'https://u.test/x', 'https://u.test/b', 'https://u.test/b2'],
    };
    it('keeps a held setup in the tie checks of other windows', () => {
      const w8 = {
        ...win(8, []),
        urls: ['https://u.test/x', 'https://u.test/b', 'https://u.test/c'],
      };
      expect(matchLayouts([alpha, beta, wrong], [w7, w8], [w7, w8], new Set([7])).get(8)).toBe(
        undefined,
      );
    });
    it('does not reserve a second setup', () => {
      const w8 = { ...win(8, []), urls: ['https://u.test/x', 'https://u.test/b'] };
      expect(matchLayouts([alpha, beta], [w7, w8], [w7, w8], new Set([7])).get(8)?.layoutId).toBe(
        'Beta',
      );
    });
  });

  it('does not hand a setup to a weaker window when the stronger one is skipped as tied', () => {
    const p = 'https://p.test/';
    const q = 'https://q.test/';
    const u = (s: string) => `https://u.test/${s}`;
    const work = layout('Work', [item(p), item(q)], {
      name: 'Work',
      tabUrls: [p, q, ...['a', 'b', 'x', 'y', 'z', 'w'].map(u)],
    });
    const rival1 = layout('Rival1', [], { name: 'Rival1', tabUrls: [p, q, u('a'), u('b')] });
    const rival2 = layout('Rival2', [], { name: 'Rival2', tabUrls: [p, q, u('a'), u('c')] });
    const w1 = { ...win(1, tabs(p, q)), urls: [p, q, u('a'), u('b'), u('c')] };
    const w2 = { ...win(2, tabs(p, q)), urls: [p, q, u('d'), u('e')] };
    expect(matchLayouts([work, rival1, rival2], [w1, w2]).get(2)).toBe(undefined);
  });
});

describe('PR 48 round 8 review cases', () => {
  it('does not let a tied-strength setup with a distinctive pin hand a window to copied pins', () => {
    const [p, q, d, e] = [
      'https://p.test/',
      'https://q.test/',
      'https://d.test/',
      'https://e.test/',
    ];
    const docs = ['https://docs.test/a', 'https://docs.test/b'];
    const work = layout('Work', [], { name: 'Work', tabUrls: docs });
    const copies = layout('Copies', [item(p), item(q), item(e)], { lastUsed: 10 });
    const other = layout('Other', [item(p), item(d)]);
    const w1 = { ...win(1, tabs(p, q, d)), urls: [p, q, d, ...docs] };
    const w2 = { ...win(2, tabs(p, q)), urls: [p, q] };
    const w3 = { ...win(3, tabs(e)), urls: [e] };
    const m = matchLayouts([work, copies, other], [w1, w3], [w1, w2, w3]);
    expect(m.get(1)?.layoutId).toBe('Work');
  });
});

describe('PR 48 round 9 review cases', () => {
  it('holds a pinned layout when an unresolved pinned URL could qualify a timeout peer', () => {
    const staple = 'https://staple.test/';
    const saved = layout('Staple', [], { essentials: [item(staple)] });
    const current = win(1, tabs(staple));
    const blockers = new Set([2]);
    const possible = { ...win(2, tabs('https://other.test/', '')), incomplete: true };
    const incompatible = {
      ...win(2, tabs('https://other.test/', 'https://extra.test/', '')),
      incomplete: true,
    };
    expect(matchLayouts([saved], [current, possible], [current, possible], blockers).size).toBe(0);
    expect(
      matchLayouts([saved], [current, incompatible], [current, incompatible], blockers).get(1)
        ?.layoutId,
    ).toBe('Staple');
  });

  it('restores Work when a copied-only claim borrows another window’s distinctive pin', () => {
    const p = 'https://shared-p.test/';
    const q = 'https://shared-q.test/';
    const r = 'https://shared-r.test/';
    const d2 = 'https://own.test/';
    const d3 = 'https://mixed.test/';
    const docs = ['https://work.test/a', 'https://work.test/b'];
    const work = layout('Work', [], { name: 'Work', tabUrls: docs });
    const own = layout('W2Own', [item(p), item(q), item(r), item(d2)]);
    const mixed = layout('Mixed', [item(p), item(q), item(r), item(d3)]);
    const w1 = { ...win(1, tabs(p, q, r)), urls: [p, q, r, ...docs] };
    const w2 = { ...win(2, tabs(p, q, r, d2)), urls: [p, q, r, d2, ...docs] };
    const w3 = { ...win(3, tabs(d3)), urls: [d3] };
    const matches = matchLayouts([work, own, mixed], [w1, w2, w3]);
    expect([1, 2, 3].map((id) => matches.get(id)?.layoutId)).toEqual(['Work', 'W2Own', 'Mixed']);
  });

  it('keeps a saved distinctive Staple when a copied-only setup ties its pin count', () => {
    const p = 'https://shared-p.test/';
    const q = 'https://shared-q.test/';
    const d = 'https://staple.test/';
    const a = 'https://work.test/a';
    const b = 'https://work.test/b';
    const staple = item(d);
    const distinctive = layout('MyStaples', [item(p)], {
      name: 'MyStaples',
      essentials: [staple],
      tabUrls: [p, d],
    });
    const copies = layout('Copies', [item(p), item(q)]);
    const work = layout('Work', [], { name: 'Work', tabUrls: [a, b] });
    const w1 = { ...win(1, tabs(p, q, d)), urls: [p, q, d, a, b] };
    const w2 = { ...win(2, tabs(p, q)), urls: [p, q] };

    const matches = matchLayouts([distinctive, copies, work], [w1, w2]);
    expect({
      w1: matches.get(1)?.layoutId,
      stapleTab: matches.get(1)?.bind.get(staple.id),
      w2: matches.get(2)?.layoutId,
    }).toEqual({ w1: 'MyStaples', stapleTab: 102, w2: 'Copies' });
  });

  it('tries the ordinary URLs when a stronger window wins the priority pin assignment', () => {
    const p = 'https://shared-p.test/';
    const q = 'https://shared-q.test/';
    const d = 'https://staple.test/';
    const e = 'https://extra-e.test/';
    const f = 'https://extra-f.test/';
    const docs = ['https://work.test/a', 'https://work.test/b'];
    const distinctive = layout('MyStaples', [item(p), item(d), item(e), item(f)], {
      name: 'MyStaples',
      tabUrls: [p, d, e, f],
    });
    const other = layout('Other', [item(q), item(d)]);
    const work = layout('Work', [], { name: 'Work', tabUrls: docs });
    const w1 = { ...win(1, tabs(p, q, d)), urls: [p, q, d, ...docs] };
    const w2 = { ...win(2, tabs(p, e, f)), urls: [p, e, f] };
    const witness = { ...win(3, tabs(q)), urls: [q] };
    const matches = matchLayouts([distinctive, other, work], [w1, w2], [w1, w2, witness]);
    expect([1, 2].map((id) => matches.get(id)?.layoutId)).toEqual(['Work', 'MyStaples']);
  });
});
