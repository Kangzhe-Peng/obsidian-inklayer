import {
  DEFAULT_PAPER_HEIGHT,
  DEFAULT_PAPER_WIDTH,
  MAX_PAPER_WIDTH,
  MIN_PAPER_WIDTH,
  PAPER_GROWTH_MARGIN,
} from "../constants";

/** Deliberately small set of document widths; 1024 preserves the current default. */
export const PAPER_WIDTH_PRESETS = [768, 1024, 1280, 1536] as const;
export type PaperWidthPreset = (typeof PAPER_WIDTH_PRESETS)[number];

export function isPaperWidthPreset(value: number): value is PaperWidthPreset {
  return PAPER_WIDTH_PRESETS.some((preset) => preset === value);
}

/** Refuse a shrink that would place existing ink on or beyond the paper edge. */
export function paperWidthContainsContent(
  paperWidth: number,
  maxContentX: number | null,
  safeMargin = 24,
): boolean {
  if (maxContentX === null || !Number.isFinite(maxContentX)) return true;
  return maxContentX + Math.max(0, safeMargin) <= paperWidth;
}

/** Normalize untrusted or legacy paper width without consulting the viewport. */
export function normalizePaperWidth(value: unknown, fallback = DEFAULT_PAPER_WIDTH): number {
  const candidate = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(candidate)) return normalizePaperWidth(fallback, DEFAULT_PAPER_WIDTH);
  return Math.min(MAX_PAPER_WIDTH, Math.max(MIN_PAPER_WIDTH, candidate));
}

/**
 * Scale a fixed-width document to the available viewport. Wide screens never
 * enlarge it above 100%; narrow screens shrink the entire paper uniformly.
 */
export function paperFitScale(paperWorldWidth: number, viewportWidthPx: number): number {
  const width = normalizePaperWidth(paperWorldWidth);
  const viewport = Number.isFinite(viewportWidthPx) ? Math.max(1, viewportWidthPx) : width;
  return Math.min(1, viewport / width);
}

/** Keep the same world-space scroll position when a responsive scale changes. */
export function rescaleScrollOffset(
  scrollPx: number,
  previousScale: number,
  nextScale: number,
): number {
  const safePrevious = Number.isFinite(previousScale) && previousScale > 0 ? previousScale : 1;
  const safeNext = Number.isFinite(nextScale) && nextScale > 0 ? nextScale : 1;
  return Math.max(0, scrollPx / safePrevious) * safeNext;
}

/** Number of fixed-height sheets needed to contain a world-space paper height. */
export function pageCountForHeight(height: number): number {
  const safeHeight = Number.isFinite(height)
    ? Math.max(DEFAULT_PAPER_HEIGHT, height)
    : DEFAULT_PAPER_HEIGHT;
  return Math.max(1, Math.ceil(safeHeight / DEFAULT_PAPER_HEIGHT));
}

/** Zero-based page containing a world-space vertical position. */
export function pageIndexAtY(y: number, pageCount: number): number {
  const safeY = Number.isFinite(y) ? Math.max(0, y) : 0;
  return (
    Math.min(Math.max(1, Math.floor(pageCount)), Math.floor(safeY / DEFAULT_PAPER_HEIGHT) + 1) - 1
  );
}

/** Deterministic, whole-page height; viewport dimensions never alter it. */
export function paperHeightForContent(maxContentY: number | null): number {
  const contentHeight =
    typeof maxContentY === "number" && Number.isFinite(maxContentY)
      ? maxContentY + PAPER_GROWTH_MARGIN
      : 0;
  return pageCountForHeight(contentHeight) * DEFAULT_PAPER_HEIGHT;
}
