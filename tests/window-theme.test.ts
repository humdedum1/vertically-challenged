import { describe, expect, it } from 'vitest';
import { windowThemeId } from '../src/sidepanel/window-theme';

const themes = [{ id: 'nord' }, { id: 'custom-abcdef123456' }];

describe('windowThemeId', () => {
  it('uses the window’s own theme when it has one this browser can draw', () => {
    expect(windowThemeId('nord', 'dracula', themes, true)).toBe('nord');
    expect(windowThemeId('custom-abcdef123456', 'dracula', themes, true)).toBe(
      'custom-abcdef123456',
    );
    expect(windowThemeId(undefined, 'dracula', themes, true)).toBe('dracula');
    expect(windowThemeId(null, 'dracula', themes, true)).toBe('dracula');
  });

  it('shows the user’s own theme, not the built-in fallback, when a custom one is missing (#56)', () => {
    expect(windowThemeId('custom-000000000000', 'dracula', themes, true)).toBe('dracula');
  });

  it('keeps a custom id while custom themes are still loading, so nothing flashes', () => {
    expect(windowThemeId('custom-000000000000', 'dracula', [], false)).toBe('custom-000000000000');
  });
});
