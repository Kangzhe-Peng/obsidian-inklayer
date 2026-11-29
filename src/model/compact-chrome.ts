export const MIN_COMPACT_TAB_HEIGHT = 26;
export const MAX_COMPACT_TAB_HEIGHT = 64;
export const DEFAULT_COMPACT_TAB_HEIGHT = 30;

export const MIN_COMPACT_VIEW_HEADER_HEIGHT = 24;
export const MAX_COMPACT_VIEW_HEADER_HEIGHT = 64;
export const DEFAULT_COMPACT_VIEW_HEADER_HEIGHT = 28;
export const MIN_COMPACT_VIEW_BUTTON_SIZE = 24;

function clampHeight(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function normalizeCompactTabHeight(value: unknown): number {
  return clampHeight(
    value,
    DEFAULT_COMPACT_TAB_HEIGHT,
    MIN_COMPACT_TAB_HEIGHT,
    MAX_COMPACT_TAB_HEIGHT,
  );
}

export function normalizeCompactViewHeaderHeight(value: unknown): number {
  return clampHeight(
    value,
    DEFAULT_COMPACT_VIEW_HEADER_HEIGHT,
    MIN_COMPACT_VIEW_HEADER_HEIGHT,
    MAX_COMPACT_VIEW_HEADER_HEIGHT,
  );
}
