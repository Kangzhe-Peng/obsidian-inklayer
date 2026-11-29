/** Pure page-scoping helpers for current-page handwriting recognition. */

import { DEFAULT_PAPER_HEIGHT } from "../constants";
import { type Bounds, type Stroke, strokeBounds } from "../model/document";
import type { PageRecognitionInput } from "./page-batch";

/** Return strokes whose bounds intersect an arbitrary real page rectangle. */
export function strokesInBounds(strokes: readonly Stroke[], page: Bounds): Stroke[] {
  return strokes.filter((stroke) => {
    const bounds = strokeBounds(stroke);
    return (
      bounds !== null &&
      bounds.maxX >= page.minX &&
      bounds.minX < page.maxX &&
      bounds.maxY >= page.minY &&
      bounds.minY < page.maxY
    );
  });
}

/** Build ordered fixed-paper page inputs for whole-note recognition. */
export function fixedRecognitionPages(
  strokes: readonly Stroke[],
  pageCount: number,
  pageHeight = DEFAULT_PAPER_HEIGHT,
): PageRecognitionInput[] {
  const count = Number.isFinite(pageCount) ? Math.max(1, Math.floor(pageCount)) : 1;
  return Array.from({ length: count }, (_, index) => ({
    pageNumber: index + 1,
    strokes: strokesOnPage(strokes, index, pageHeight),
  }));
}

/** Build ordered arbitrary-bounds page inputs for PDF-backed recognition. */
export function boundedRecognitionPages(
  strokes: readonly Stroke[],
  pages: readonly Bounds[],
): PageRecognitionInput[] {
  return pages.map((bounds, index) => ({
    pageNumber: index + 1,
    strokes: strokesInBounds(strokes, bounds),
  }));
}

/** Return strokes whose bounds intersect the requested zero-based paper page. */
export function strokesOnPage(
  strokes: readonly Stroke[],
  pageIndex: number,
  pageHeight = DEFAULT_PAPER_HEIGHT,
): Stroke[] {
  const safeIndex = Number.isFinite(pageIndex) ? Math.max(0, Math.floor(pageIndex)) : 0;
  const safeHeight =
    Number.isFinite(pageHeight) && pageHeight > 0 ? pageHeight : DEFAULT_PAPER_HEIGHT;
  const top = safeIndex * safeHeight;
  const bottom = top + safeHeight;
  return strokesInBounds(strokes, {
    minX: -Infinity,
    minY: top,
    maxX: Infinity,
    maxY: bottom,
  });
}
