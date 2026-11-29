import { describe, expect, it } from "vitest";
import { emptyDocument, primaryRegion } from "../../src/model/document";
import {
  EMBED_PREVIEW_PAD_LEFT,
  EMBED_PREVIEW_PAD_RIGHT,
  EMBED_PREVIEW_PAD_Y,
  staticPreviewBounds,
  staticStrokeOutline,
} from "../../src/view/embed-layout";

describe("static handwriting preview bounds", () => {
  it("measures the filled outline instead of clipping at sample centers", () => {
    const doc = emptyDocument(1024);
    const stroke = {
      id: "s1",
      tool: "pen" as const,
      color: "#111111",
      size: 24,
      pts: [10, 20, 0.5, 120, 20, 0.5],
    };
    primaryRegion(doc).strokes.push(stroke);
    const outline = staticStrokeOutline(stroke);
    const visualMinX = Math.min(...outline.map((point) => point[0]));
    const visualMaxX = Math.max(...outline.map((point) => point[0]));
    const bounds = staticPreviewBounds(doc);

    expect(bounds).not.toBeNull();
    expect(bounds!.minX).toBeCloseTo(visualMinX - EMBED_PREVIEW_PAD_LEFT);
    expect(bounds!.maxX).toBeCloseTo(visualMaxX + EMBED_PREVIEW_PAD_RIGHT);
    expect(bounds!.minY).toBeLessThan(20 - EMBED_PREVIEW_PAD_Y);
    expect(bounds!.maxY).toBeGreaterThan(20 + EMBED_PREVIEW_PAD_Y);
  });

  it("returns null for an empty document", () => {
    expect(staticPreviewBounds(emptyDocument(1024))).toBeNull();
  });

  it("keeps a larger leading gutter without wasting trailing line width", () => {
    expect(EMBED_PREVIEW_PAD_LEFT).toBeGreaterThanOrEqual(10);
    expect(EMBED_PREVIEW_PAD_RIGHT).toBeGreaterThanOrEqual(2);
    expect(EMBED_PREVIEW_PAD_LEFT).toBeGreaterThan(EMBED_PREVIEW_PAD_RIGHT);
  });
});
