/**
 * Pure PDF-backed paper geometry.
 *
 * PDF pages are deliberately kept as independent rectangles. A textbook may
 * mix portrait, landscape, cropped, and oversized pages, so no caller may
 * infer page bounds from a fixed height or from the first page's aspect ratio.
 * Coordinates exposed to the ink engine are top-left, y-down world pixels at
 * PDF.js viewport scale 1. The source PDF remains immutable.
 */

export const PDF_SOURCE_VERSION = 1;
export const DEFAULT_PDF_PAGE_GAP = 24;

export interface PdfPageGeometryV1 {
  /** Zero-based PDF page index. */
  index: number;
  /** Display width after the page's intrinsic rotation, at PDF.js scale 1. */
  width: number;
  /** Display height after the page's intrinsic rotation, at PDF.js scale 1. */
  height: number;
  /** Clockwise intrinsic page rotation normalized to 0/90/180/270. */
  rotation: number;
  /** PDF default-user-space view box [x1, y1, x2, y2]. */
  view: [number, number, number, number];
  /** PDF user-unit multiplier, normally 1. */
  userUnit: number;
}

export interface PdfSourceV1 {
  version: 1;
  /** Vault path of the immutable source PDF. */
  path: string;
  /** PDF.js document fingerprint used to detect replacement/reordering. */
  fingerprint: string;
  pageGap: number;
  pages: PdfPageGeometryV1[];
}

export interface PdfPageLayoutEntry extends PdfPageGeometryV1 {
  /** Top-left position of the page inside the inklayer world. */
  x: number;
  y: number;
}

export interface PdfPageLayout {
  width: number;
  height: number;
  gap: number;
  pages: PdfPageLayoutEntry[];
}

/** Resolved PDF outline entry; pageIndex is null for non-page/external links. */
export interface PdfOutlineEntry {
  title: string;
  pageIndex: number | null;
  children: PdfOutlineEntry[];
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeRotation(value: unknown): number {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : 0;
  const snapped = Math.round(numeric / 90) * 90;
  return ((snapped % 360) + 360) % 360;
}

function normalizeView(
  value: unknown,
  width: number,
  height: number,
): [number, number, number, number] {
  if (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  ) {
    return [Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3])];
  }
  return [0, 0, width, height];
}

/** Defensive normalization for on-disk PDF metadata. Invalid pages are dropped. */
export function normalizePdfSource(raw: unknown): PdfSourceV1 | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  if (typeof source.path !== "string" || source.path.trim().length === 0) return undefined;
  if (!Array.isArray(source.pages)) return undefined;
  const pages: PdfPageGeometryV1[] = [];
  source.pages.forEach((value, fallbackIndex) => {
    if (!value || typeof value !== "object") return;
    const page = value as Record<string, unknown>;
    const width = finitePositive(page.width, 0);
    const height = finitePositive(page.height, 0);
    if (width <= 0 || height <= 0) return;
    const candidateIndex =
      typeof page.index === "number" && Number.isInteger(page.index) && page.index >= 0
        ? page.index
        : fallbackIndex;
    pages.push({
      index: candidateIndex,
      width,
      height,
      rotation: normalizeRotation(page.rotation),
      view: normalizeView(page.view, width, height),
      userUnit: finitePositive(page.userUnit, 1),
    });
  });
  pages.sort((a, b) => a.index - b.index);
  if (pages.length === 0) return undefined;
  return {
    version: PDF_SOURCE_VERSION,
    path: source.path,
    fingerprint: typeof source.fingerprint === "string" ? source.fingerprint : "",
    pageGap: finitePositive(source.pageGap, DEFAULT_PDF_PAGE_GAP),
    pages,
  };
}

/** Build the centered, variable-height world layout used by the shared ink surface. */
export function layoutPdfPages(source: PdfSourceV1): PdfPageLayout {
  const gap = finitePositive(source.pageGap, DEFAULT_PDF_PAGE_GAP);
  const width = Math.max(1, ...source.pages.map((page) => page.width));
  let y = 0;
  const pages = source.pages.map<PdfPageLayoutEntry>((page) => {
    const entry = { ...page, x: (width - page.width) / 2, y };
    y += page.height + gap;
    return entry;
  });
  return {
    width,
    height: Math.max(1, y - gap),
    gap,
    pages,
  };
}

/** Clamp a persisted PDF page index to the currently loaded document. */
export function clampPdfPageIndex(pageIndex: number | undefined, pageCount: number): number {
  if (pageCount <= 0 || !Number.isSafeInteger(pageIndex) || pageIndex === undefined) return 0;
  return Math.min(pageCount - 1, Math.max(0, pageIndex));
}

/** Compare only geometry that can move existing world-space annotations. */
export function pdfSourceGeometryEqual(left: PdfSourceV1, right: PdfSourceV1): boolean {
  if (left.pages.length !== right.pages.length || Math.abs(left.pageGap - right.pageGap) >= 0.01)
    return false;
  return left.pages.every((page, index) => {
    const other = right.pages[index];
    return (
      other !== undefined &&
      page.index === other.index &&
      page.rotation === other.rotation &&
      Math.abs(page.userUnit - other.userUnit) < 0.0001 &&
      Math.abs(page.width - other.width) < 0.01 &&
      Math.abs(page.height - other.height) < 0.01 &&
      page.view.every((value, component) => Math.abs(value - other.view[component]) < 0.01)
    );
  });
}

/** Page containing y, or the nearest page when y is in an inter-page gap. */
export function pdfPageIndexAtY(layout: PdfPageLayout, y: number): number {
  const pages = layout.pages;
  if (pages.length === 0) return 0;
  let low = 0;
  let high = pages.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const page = pages[middle];
    if (y < page.y) high = middle - 1;
    else if (y > page.y + page.height) low = middle + 1;
    else return middle;
  }
  if (low <= 0) return 0;
  if (low >= pages.length) return pages.length - 1;
  const before = pages[low - 1];
  const after = pages[low];
  return y - (before.y + before.height) <= after.y - y ? low - 1 : low;
}

/** Inclusive range of pages intersecting the viewport plus a page overscan. */
export function visiblePdfPageRange(
  layout: PdfPageLayout,
  top: number,
  bottom: number,
  overscanPages = 1,
): { first: number; last: number } | null {
  if (layout.pages.length === 0 || bottom < top) return null;
  const firstVisible = pdfPageIndexAtY(layout, top);
  const lastVisible = pdfPageIndexAtY(layout, bottom);
  return {
    first: Math.max(0, firstVisible - Math.max(0, overscanPages)),
    last: Math.min(layout.pages.length - 1, lastVisible + Math.max(0, overscanPages)),
  };
}

export function pdfPageWorldBounds(layout: PdfPageLayout, pageIndex: number) {
  const page = layout.pages[pageIndex];
  if (!page) return null;
  return {
    minX: page.x,
    minY: page.y,
    maxX: page.x + page.width,
    maxY: page.y + page.height,
  };
}

export function pdfPageToWorld(
  layout: PdfPageLayout,
  pageIndex: number,
  point: { x: number; y: number },
): { x: number; y: number } | null {
  const page = layout.pages[pageIndex];
  return page ? { x: page.x + point.x, y: page.y + point.y } : null;
}

export function pdfWorldToPage(
  layout: PdfPageLayout,
  point: { x: number; y: number },
): { pageIndex: number; x: number; y: number } | null {
  const pageIndex = pdfPageIndexAtY(layout, point.y);
  const page = layout.pages[pageIndex];
  if (!page) return null;
  return { pageIndex, x: point.x - page.x, y: point.y - page.y };
}
