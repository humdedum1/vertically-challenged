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

  it('dispose drops a pending reveal when called unbound', () => {
    const { dispose } = fr;
    fr.windowFocus();
    fr.treeFocus();
    dispose();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

  it('TabList passes the focus and capture-phase pointer handlers to the window', () => {
    const source = readFileSync(
      new URL('../src/sidepanel/components/TabList.svelte', import.meta.url),
      'utf8',
    );
    const { fragment } = parse(source, { modern: true });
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
