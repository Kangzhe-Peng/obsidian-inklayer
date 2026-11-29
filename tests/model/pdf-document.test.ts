import { describe, expect, it } from "vitest";
import {
  clampPdfPageIndex,
  layoutPdfPages,
  normalizePdfSource,
  pdfPageIndexAtY,
  pdfPageToWorld,
  pdfSourceGeometryEqual,
  pdfWorldToPage,
  visiblePdfPageRange,
  type PdfSourceV1,
} from "../../src/model/pdf-document";

const source: PdfSourceV1 = {
  version: 1,
  path: "Books/mixed.pdf",
  fingerprint: "abc",
  pageGap: 20,
  pages: [
    { index: 0, width: 600, height: 800, rotation: 0, view: [0, 0, 600, 800], userUnit: 1 },
    { index: 1, width: 900, height: 500, rotation: 90, view: [0, 0, 500, 900], userUnit: 1 },
    { index: 2, width: 400, height: 1000, rotation: 0, view: [10, 20, 410, 1020], userUnit: 2 },
  ],
};

describe("PDF page geometry", () => {
  it("clamps persisted page memory to the loaded page count", () => {
    expect(clampPdfPageIndex(undefined, source.pages.length)).toBe(0);
    expect(clampPdfPageIndex(-1, source.pages.length)).toBe(0);
    expect(clampPdfPageIndex(1.5, source.pages.length)).toBe(0);
    expect(clampPdfPageIndex(99, source.pages.length)).toBe(2);
    expect(clampPdfPageIndex(2, 0)).toBe(0);
  });

  it("lays out every page using its own dimensions", () => {
    const layout = layoutPdfPages(source);
    expect(layout.width).toBe(900);
    expect(layout.height).toBe(2340);
    expect(layout.pages.map(({ x, y, width, height }) => ({ x, y, width, height }))).toEqual([
      { x: 150, y: 0, width: 600, height: 800 },
      { x: 0, y: 820, width: 900, height: 500 },
      { x: 250, y: 1340, width: 400, height: 1000 },
    ]);
  });

  it("maps world and page-local coordinates without assuming a shared ratio", () => {
    const layout = layoutPdfPages(source);
    expect(pdfPageToWorld(layout, 2, { x: 25, y: 40 })).toEqual({ x: 275, y: 1380 });
    expect(pdfWorldToPage(layout, { x: 275, y: 1380 })).toEqual({
      pageIndex: 2,
      x: 25,
      y: 40,
    });
  });

  it("chooses the nearest real page inside gaps", () => {
    const layout = layoutPdfPages(source);
    expect(pdfPageIndexAtY(layout, 805)).toBe(0);
    expect(pdfPageIndexAtY(layout, 816)).toBe(1);
  });

  it("returns a bounded visible range with overscan", () => {
    const layout = layoutPdfPages(source);
    expect(visiblePdfPageRange(layout, 850, 1100, 1)).toEqual({ first: 0, last: 2 });
  });

  it("normalizes persisted geometry and drops invalid pages", () => {
    const normalized = normalizePdfSource({
      path: "book.pdf",
      fingerprint: 42,
      pageGap: -1,
      pages: [
        { width: 500, height: 700, rotation: -90, view: [0, 0, 500, 700], userUnit: 1 },
        { width: 0, height: 700 },
      ],
    });
    expect(normalized?.pages).toHaveLength(1);
    expect(normalized?.pages[0].rotation).toBe(270);
    expect(normalized?.pageGap).toBe(24);
  });

  it("detects geometry changes independently of path and fingerprint", () => {
    expect(
      pdfSourceGeometryEqual(source, {
        ...source,
        path: "Renamed/mixed.pdf",
        fingerprint: "new-fingerprint",
      }),
    ).toBe(true);
    const changed = {
      ...source,
      pages: source.pages.map((page, index) =>
        index === 1 ? { ...page, height: page.height + 1 } : page,
      ),
    };
    expect(pdfSourceGeometryEqual(source, changed)).toBe(false);
  });
});
