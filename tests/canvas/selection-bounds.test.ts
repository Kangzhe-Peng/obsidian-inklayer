import { describe, expect, it } from "vitest";
import { selectionBoundsFromCorners, selectionScaleFromCorner } from "../../src/view/ink-surface";

describe("selectionBoundsFromCorners", () => {
  it("preserves an unconstrained rectangular drag", () => {
    expect(selectionBoundsFromCorners({ x: 10, y: 20 }, { x: 70, y: 50 }, "rectangle")).toEqual({
      minX: 10,
      minY: 20,
      maxX: 70,
      maxY: 50,
    });
  });

  it("normalizes a reverse rectangular drag", () => {
    expect(selectionBoundsFromCorners({ x: 10, y: 20 }, { x: -50, y: 40 }, "rectangle")).toEqual({
      minX: -50,
      minY: 20,
      maxX: 10,
      maxY: 40,
    });
  });
});

describe("selectionScaleFromCorner", () => {
  it("keeps the opposite corner fixed and projects a uniform scale", () => {
    expect(selectionScaleFromCorner({ x: 0, y: 0 }, { x: 100, y: 50 }, { x: 200, y: 100 })).toBe(2);
    expect(selectionScaleFromCorner({ x: 100, y: 50 }, { x: 0, y: 0 }, { x: 50, y: 25 })).toBe(0.5);
  });

  it("guards degenerate and inverted drags", () => {
    expect(selectionScaleFromCorner({ x: 1, y: 1 }, { x: 1, y: 1 }, { x: 20, y: 20 })).toBe(1);
    expect(selectionScaleFromCorner({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: -10, y: -10 })).toBe(
      0.05,
    );
  });
});
