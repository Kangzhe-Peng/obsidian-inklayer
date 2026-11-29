/**
 * Theme-adaptive ink resolution. Monochrome ink (the default black/white
 * swatches) is stored as the hex the user picked, but *means* "default ink" —
 * so at render time both extremes map to whatever is legible on the current
 * paper: white ink on a dark theme, near-black on a light one. Without this, a
 * note written in white on a dark-mode device renders invisibly on a
 * light-mode device (and vice versa). Deliberate colors are never remapped.
 *
 * Pure. No DOM.
 */

/** Ink used on dark paper. */
export const INK_ON_DARK = "#ffffff";
/** Ink used on light paper. */
export const INK_ON_LIGHT = "#1a1a1a";

/** Bright marker pigments; opacity remains controlled by the stroke/settings. */
export const HIGHLIGHTER_YELLOW = "#ffff00";
export const HIGHLIGHTER_GREEN = "#80ff00";

/** Refresh the two original marker swatches without rewriting saved notes. */
export function resolveHighlighterColor(color: string, tool: string): string {
  if (tool !== "highlighter") return color;
  switch (color.trim().toLowerCase()) {
    case "#ffd43b":
      return HIGHLIGHTER_YELLOW;
    case "#69db7c":
      return HIGHLIGHTER_GREEN;
    default:
      return color;
  }
}

/** Shared by live, committed, selection and embedded ink. */
export function resolveStrokeColor(color: string, tool: string, darkTheme: boolean): string {
  return resolveInkColor(resolveHighlighterColor(color, tool), darkTheme);
}

/** Colors that mean "default ink" rather than a deliberate hue. */
const THEME_INKS = new Set(["#ffffff", "#fff", "#1a1a1a", "#000000", "#000"]);

export function isThemeInk(color: string): boolean {
  return THEME_INKS.has(color.trim().toLowerCase());
}

/** The color to actually paint, given the stored color and the paper theme. */
export function resolveInkColor(color: string, darkTheme: boolean): string {
  if (!isThemeInk(color)) return color;
  return darkTheme ? INK_ON_DARK : INK_ON_LIGHT;
}
