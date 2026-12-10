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

  it('dispose drops a pending reveal', () => {
    fr.windowFocus();
    fr.treeFocus();
    fr.dispose();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });
  it('handlers are plain functions, so TabList can pass them to <svelte:window> unbound', () => {
    const { windowFocus, treeFocus, pointerDown, pointerUp, pointerCancel, dispose } = fr;
    windowFocus();
    treeFocus();
    pointerDown();
    pointerUp();
    pointerCancel();
    dispose();
    vi.advanceTimersByTime(1000);
    expect(reveal).not.toHaveBeenCalled();
  });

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
