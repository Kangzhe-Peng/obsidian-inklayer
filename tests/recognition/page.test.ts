import { describe, expect, it } from "vitest";
import type { Stroke } from "../../src/model/document";
import {
  boundedRecognitionPages,
  fixedRecognitionPages,
  strokesInBounds,
  strokesOnPage,
} from "../../src/recognition/page";

function stroke(id: string, minY: number, maxY = minY): Stroke {
  return {
    id,
    color: "#000000",
    size: 2,
    tool: "pen",
    pts: [10, minY, 0.5, 20, maxY, 0.5],
  };
}

describe("current-page recognition scope", () => {
  it("selects only strokes intersecting the requested page", () => {
    const strokes = [stroke("p1", 100), stroke("p2", 1500), stroke("p3", 2900)];
    expect(strokesOnPage(strokes, 1).map((item) => item.id)).toEqual(["p2"]);
  });

  it("includes a stroke that crosses the page boundary", () => {
    const crossing = stroke("crossing", 1390, 1410);
    expect(strokesOnPage([crossing], 0)).toEqual([crossing]);
    expect(strokesOnPage([crossing], 1)).toEqual([crossing]);
  });

  it("normalizes an invalid page index to the first page", () => {
    expect(strokesOnPage([stroke("p1", 100)], Number.NaN)).toHaveLength(1);
  });

  it("uses both axes for a narrow centered PDF page", () => {
    const inside = stroke("inside", 100);
    const outside = { ...stroke("outside", 100), pts: [800, 100, 0.5, 820, 120, 0.5] };
    expect(
      strokesInBounds([inside, outside], { minX: 0, minY: 0, maxX: 500, maxY: 700 }).map(
        (item) => item.id,
      ),
    ).toEqual(["inside"]);
  });

  it("builds ordered fixed and bounded page inputs without combining strokes", () => {
    const strokes = [stroke("p1", 100), stroke("p2", 1500), stroke("p3", 2900)];
    expect(
      fixedRecognitionPages(strokes, 3).map((page) => page.strokes.map((item) => item.id)),
    ).toEqual([["p1"], ["p2"], ["p3"]]);
    expect(
      boundedRecognitionPages(strokes, [
        { minX: 0, minY: 0, maxX: 100, maxY: 1400 },
        { minX: 0, minY: 1400, maxX: 100, maxY: 2800 },
      ]).map((page) => page.pageNumber),
    ).toEqual([1, 2]);
  });
});
