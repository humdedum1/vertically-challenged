import { readFileSync } from 'node:fs';
import { parse } from 'svelte/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFocusReveal, type FocusReveal } from '../src/sidepanel/model/focus-reveal';

let reveal: ReturnType<typeof vi.fn<() => void>>;
let fr: FocusReveal;

beforeEach(() => {
  vi.useFakeTimers();
  reveal = vi.fn<() => void>();
  fr = createFocusReveal(reveal);
});
afterEach(() => {
  fr.dispose();
  vi.useRealTimers();
});

describe('focus reveal', () => {
  it('reveals at once when the tree gets focus inside the panel (Tab from a button)', () => {
    fr.treeFocus();
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it('reveals after a moment when focus comes back from outside with no press (Tab in, F6)', () => {
    fr.windowFocus();
    fr.treeFocus();
    expect(reveal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it('drops the deferred reveal when the tree loses focus first', () => {
    fr.windowFocus();
    fr.treeFocus();
    fr.treeBlur();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('Chrome order (focus, then pointerdown): a held click does not reveal', () => {
    fr.windowFocus();
    fr.treeFocus();
    fr.pointerDown();
    vi.advanceTimersByTime(250);
    fr.pointerUp();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('Firefox order (pointerdown, then focus): a held click does not reveal (#113)', () => {
    fr.pointerDown();
    fr.windowFocus();
    fr.treeFocus();
    vi.advanceTimersByTime(250);
    fr.pointerUp();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('Firefox order: a quick click does not reveal either', () => {
    fr.pointerDown();
    fr.windowFocus();
    fr.treeFocus();
    vi.advanceTimersByTime(20);
    fr.pointerUp();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('a focus during a press inside the panel does not reveal', () => {
    fr.pointerDown();
    fr.treeFocus();
    fr.pointerCancel();
    expect(reveal).not.toHaveBeenCalled();
  });

  it('keyboard focus after a released press reveals as before', () => {
    fr.pointerDown();
    fr.pointerUp();
    fr.treeFocus();
    expect(reveal).toHaveBeenCalledTimes(1);
    fr.pointerDown();
    fr.pointerCancel();
    fr.windowFocus();
    fr.treeFocus();
    vi.advanceTimersByTime(100);
    expect(reveal).toHaveBeenCalledTimes(2);
  });

  it('calls enter at once when focus comes in from outside with no press (#162)', () => {
    const enter = vi.fn<() => void>();
    const f = createFocusReveal(reveal, enter);
    f.windowFocus();
    f.treeFocus();
    expect(enter).toHaveBeenCalledTimes(1);
    expect(reveal).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(reveal).toHaveBeenCalledTimes(1);
    f.dispose();
  });

  it('calls enter and reveals at once for outside focus with no window focus first (#162)', () => {
    const enter = vi.fn<() => void>();
    const f = createFocusReveal(reveal, enter);
    f.treeFocus(true);
    expect(enter).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalledTimes(1);
    f.dispose();
  });

  it('outside focus during a press does not enter', () => {
    const enter = vi.fn<() => void>();
    const f = createFocusReveal(reveal, enter);
    f.pointerDown();
    f.treeFocus(true);
    expect(enter).not.toHaveBeenCalled();
    f.dispose();
  });

  it('does not call enter for focus inside the panel or during a press', () => {
    const enter = vi.fn<() => void>();
    const f = createFocusReveal(reveal, enter);
    f.treeFocus();
    f.pointerDown();
    f.windowFocus();
    f.treeFocus();
    f.pointerUp();
    expect(enter).not.toHaveBeenCalled();
    f.dispose();
  });

  describe('sidebar entry (#164)', () => {
    const tree = Object.assign(new EventTarget(), { focus: () => fr.treeFocus(true, tree) });
    const footer = new EventTarget();
    let row: number;
    beforeEach(() => {
      row = 2; // ArrowDown moved off the active row.
      fr = createFocusReveal(reveal, () => {
        row = 1;
      });
    });

    it('keeps the arrow-moved row on Tab to New page and Shift+Tab back', () => {
      fr.treeBlur();
      fr.newPageFocus(false, footer, tree);
      expect(reveal).not.toHaveBeenCalled();
      fr.treeFocus(false, tree);
      expect(row).toBe(2);
      expect(reveal).toHaveBeenCalledOnce();
    });

    it('enters on the active tab after switching windows from the page (#363)', () => {
      fr.treeBlur();
      fr.windowBlur(tree); // The unfocused document still reports the tree as active.
      fr.browserWindowFocus();
      vi.advanceTimersByTime(1000);
      fr.windowFocus();
      fr.treeFocus(true, tree);
      expect(row).toBe(1);
    });

    it('keeps the row when Firefox restores tree focus after a window switch', () => {
      fr.windowBlur(tree);
      fr.browserWindowFocus(); // Firefox reports the window before the sidebar.
      vi.advanceTimersByTime(1);
      fr.windowFocus();
      fr.treeFocus(true, tree);
      vi.advanceTimersByTime(100);
      expect(row).toBe(2);
      expect(reveal).toHaveBeenCalledOnce();
    });

    it('keeps the saved row when switching away again within 100 ms of return', () => {
      fr.windowBlur(tree);
      fr.browserWindowFocus();
      vi.advanceTimersByTime(50);
      fr.windowBlur(tree);
      vi.advanceTimersByTime(100); // The first return's timer would expire while away.
      fr.browserWindowFocus();
      fr.windowFocus();
      fr.treeFocus(true, tree);
      expect(row).toBe(2);
    });

    it('leaves restored focus on New page after a window switch', () => {
      fr.windowBlur(footer);
      fr.windowFocus();
      fr.newPageFocus(true, footer, tree);
      vi.advanceTimersByTime(100);
      expect(row).toBe(2);
      expect(reveal).not.toHaveBeenCalled();
    });

    it('hands address-bar entry via New page to the active row even after leaving the tree', () => {
      fr.windowBlur(tree);
      fr.windowFocus();
      fr.newPageFocus(true, footer, tree);
      expect(row).toBe(1);
      vi.advanceTimersByTime(100);
      expect(reveal).toHaveBeenCalledOnce();
    });

    it('redirects New page on address-bar entry without a window focus event', () => {
      fr.newPageFocus(true, footer, tree);
      expect(row).toBe(1);
      expect(reveal).toHaveBeenCalledOnce();
    });

    it('does not redirect a pointer press on New page', () => {
      fr.pointerDown();
      fr.newPageFocus(true, footer, tree);
      fr.pointerUp();
      expect(row).toBe(2);
      expect(reveal).not.toHaveBeenCalled();
    });

    it('keeps the chosen row when focus() has no attached relatedTarget', () => {
      fr.focusTree(tree);
      expect(row).toBe(2);
      expect(reveal).toHaveBeenCalledOnce();
      fr.treeFocus(true, tree);
      expect(row).toBe(1);
    });

    it('Chrome has no enter hook and never redirects New page', () => {
      fr = createFocusReveal(reveal);
      fr.windowFocus();
      fr.newPageFocus(true, footer, tree);
      vi.advanceTimersByTime(100);
      expect(reveal).not.toHaveBeenCalled();
      fr.treeFocus(true, tree);
      expect(reveal).toHaveBeenCalledOnce();
    });
  });

  it('dispose drops a pending reveal when called unbound', () => {
    const { dispose } = fr;
    fr.windowFocus();
    fr.treeFocus();
    dispose();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('TabList gates entry on Firefox and wires focus and capture-phase pointer handlers', () => {
    const source = readFileSync(
      new URL('../src/sidepanel/components/TabList.svelte', import.meta.url),
      'utf8',
    );
    const { fragment, instance } = parse(source, { modern: true });
    const focusReveal = instance?.content.body
      .flatMap((node) => (node.type === 'VariableDeclaration' ? node.declarations : []))
      .find(({ id }) => id.type === 'Identifier' && id.name === 'focusReveal');
    expect(focusReveal?.init).toMatchObject({
      callee: { name: 'createFocusReveal' },
      arguments: [
        expect.anything(),
        {
          type: 'ConditionalExpression',
          test: { object: { property: { name: 'env' } }, property: { name: 'FIREFOX' } },
          consequent: { type: 'ArrowFunctionExpression' },
          alternate: { name: 'undefined' },
        },
      ],
    });
    const window = fragment.nodes.find((node) => node.type === 'SvelteWindow');
    const handlers = window?.attributes.flatMap((attribute) =>
      attribute.type === 'Attribute' &&
      attribute.value !== true &&
      !Array.isArray(attribute.value) &&
      attribute.value.type === 'ExpressionTag'
        ? [[attribute.name, source.slice(attribute.value.start, attribute.value.end)]]
        : [],
    );

    expect(handlers).toEqual(
      expect.arrayContaining([
        ['onfocus', '{focusReveal.windowFocus}'],
        ['onpointerdowncapture', '{focusReveal.pointerDown}'],
        ['onpointerupcapture', '{focusReveal.pointerUp}'],
        ['onpointercancelcapture', '{focusReveal.pointerCancel}'],
      ]),
    );
  });

  it.each(['pointerUp', 'pointerCancel'] as const)(
    'window handlers work unbound through %s',
    (end) => {
      const { windowFocus, pointerDown, [end]: release } = fr;
      windowFocus();
      fr.treeFocus();
      expect(reveal).not.toHaveBeenCalled();

      pointerDown();
      vi.advanceTimersByTime(1000);
      expect(reveal).not.toHaveBeenCalled();

      fr.treeFocus();
      expect(reveal).not.toHaveBeenCalled();
      release();
      fr.treeFocus();
      expect(reveal).toHaveBeenCalledTimes(1);
    },
  );

  it('a click that follows a lost pointerup still ends in a normal state: the next focus reveals', () => {
    fr.pointerDown(); // pointerup never arrives
    fr.treeFocus();
    expect(reveal).not.toHaveBeenCalled(); // still looks held
    fr.pointerDown(); // the next click
    fr.pointerUp();
    fr.treeFocus();
    expect(reveal).toHaveBeenCalledTimes(1);
  });

  it('a pointercancel after a lost pointerup also clears the held state', () => {
    fr.pointerDown();
    fr.pointerCancel();
    fr.treeFocus();
    expect(reveal).toHaveBeenCalledTimes(1);
  });
});
