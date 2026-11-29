import { describe, expect, it } from "vitest";
import {
  PAPER_WIDTH_PRESETS,
  isPaperWidthPreset,
  normalizePaperWidth,
  pageCountForHeight,
  pageIndexAtY,
  paperWidthContainsContent,
  paperFitScale,
  paperHeightForContent,
  rescaleScrollOffset,
} from "../../src/model/paper-layout";

describe("responsive paper layout", () => {
  it("keeps one immutable world width across landscape and portrait", () => {
    const paperWidth = normalizePaperWidth(1024);
    const landscapeScale = paperFitScale(paperWidth, 1366);
    const portraitScale = paperFitScale(paperWidth, 600);

    expect(paperWidth).toBe(1024);
    expect(landscapeScale).toBe(1);
    expect(portraitScale).toBeCloseTo(600 / 1024);

    const handwritingWorldX = 768;
    expect((handwritingWorldX * landscapeScale) / landscapeScale).toBe(handwritingWorldX);
    expect((handwritingWorldX * portraitScale) / portraitScale).toBe(handwritingWorldX);
  });

  it("preserves the top world coordinate when orientation changes the fit scale", () => {
    const oldScale = paperFitScale(1024, 900);
    const nextScale = paperFitScale(1024, 600);
    const oldScrollPx = 420 * oldScale;
    const nextScrollPx = rescaleScrollOffset(oldScrollPx, oldScale, nextScale);
    expect(nextScrollPx / nextScale).toBeCloseTo(420);
  });

  it("grows only from document content, never from device viewport height", () => {
    expect(paperHeightForContent(null)).toBe(1400);
    expect(paperHeightForContent(500)).toBe(1400);
    expect(paperHeightForContent(1200)).toBe(2800);
  });

  it("uses fixed-height pages and clamps current-page calculations", () => {
    expect(pageCountForHeight(1400)).toBe(1);
    expect(pageCountForHeight(1401)).toBe(2);
    expect(pageIndexAtY(0, 3)).toBe(0);
    expect(pageIndexAtY(1399.9, 3)).toBe(0);
    expect(pageIndexAtY(1400, 3)).toBe(1);
    expect(pageIndexAtY(99999, 3)).toBe(2);
  });

  it("clamps malformed or unsupported persisted widths", () => {
    expect(normalizePaperWidth("bad", 1024)).toBe(1024);
    expect(normalizePaperWidth(100)).toBe(320);
    expect(normalizePaperWidth(9000)).toBe(4096);
  });

  it("offers fixed width choices with the existing 1024 default", () => {
    expect(PAPER_WIDTH_PRESETS).toEqual([768, 1024, 1280, 1536]);
    expect(isPaperWidthPreset(1024)).toBe(true);
    expect(isPaperWidthPreset(900)).toBe(false);
  });

  it("rejects shrinking paper across existing handwriting", () => {
    expect(paperWidthContainsContent(768, null)).toBe(true);
    expect(paperWidthContainsContent(768, 700)).toBe(true);
    expect(paperWidthContainsContent(768, 750)).toBe(false);
  });
});
