/**
 * When the tree gets focus, the focused row is scrolled into view, except while a
 * pointer press is under way: scrolling then moves rows under the pointer.
 *
 * When the panel gets focus back, the browser fires `focus` on the window and then on
 * the tree, which kept focus, in the same task. Chrome fires them before the
 * `pointerdown` of the click that focused the panel; Firefox fires them after it.
 * Tabbing in from outside is the same two events with no press, so that reveal waits a
 * moment, and a press (Chrome order) or a blur cancels it. A focus that arrives while
 * the button is down (Firefox order) asks for no reveal at all; otherwise VirtualList
 * would hold it and scroll on release (#113).
 *
 * `enter`, when given, runs at once when focus arrives from outside the panel with no
 * press (Shift+Tab from the address bar on Firefox, #162), so the caller can put the
 * focus on the active row before the deferred reveal scrolls to it.
 */
export const REFOCUS_REVEAL_MS = 100;

export interface FocusReveal {
  windowFocus(): void;
  treeFocus(): void;
  treeBlur(): void;
  pointerDown(): void;
  pointerUp(): void;
  pointerCancel(): void;
  dispose(): void;
}

export function createFocusReveal(reveal: () => void, enter?: () => void): FocusReveal {
  let refocusing = false;
  let pressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const release = (): void => {
    pressed = false;
  };
  return {
    windowFocus() {
      refocusing = true;
      setTimeout(() => (refocusing = false), 0);
    },
    treeFocus() {
      if (pressed) return;
      if (!refocusing) {
        reveal();
        return;
      }
      cancel();
      enter?.();
      timer = setTimeout(() => {
        timer = undefined;
        reveal();
      }, REFOCUS_REVEAL_MS);
    },
    treeBlur: cancel,
    pointerDown() {
      pressed = true;
      cancel();
    },
    pointerUp: release,
    pointerCancel: release,
    dispose: cancel,
  };
}
