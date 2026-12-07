import { isCustomId } from '../themes/custom-themes';

/**
 * The theme a window shows: its own when this browser can draw it, else the user's global
 * theme. A window's custom theme can be missing (deleted here, or not synced yet); the
 * window keeps its id, so its look comes back with the theme, and until then it shows the
 * user's own theme rather than the built-in fallback. While custom themes are still
 * loading, a custom id stands, so the cached colours don't flash.
 */
export function windowThemeId(
  own: string | null | undefined,
  global: string,
  themes: readonly { id: string }[],
  loaded: boolean,
): string {
  if (!own) return global;
  if (!loaded && isCustomId(own)) return own;
  return themes.some((t) => t.id === own) ? own : global;
}
