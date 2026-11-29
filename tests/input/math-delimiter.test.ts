import { describe, expect, it } from "vitest";
import {
  applyTextChange,
  proposeDisplayMathRepair,
  scanMathDelimiters,
} from "../../src/input/math-delimiter-model";
import { mathInputAction, safeDeletionChanges } from "../../src/input/math-delimiter-guard";

function applyRanges(source: string, ranges: Array<{ from: number; to: number }>): string {
  return ranges
    .slice()
    .sort((left, right) => right.from - left.from)
    .reduce((value, range) => applyTextChange(value, range.from, range.to, ""), source);
}

describe("math delimiter model", () => {
  it("pairs display math on its own delimiter lines", () => {
    const scan = scanMathDelimiters("before\n$$\nBODY\n$$\nafter");
    expect(scan.unmatchedDisplay).toEqual([]);
    expect(scan.pairs).toEqual([
      { kind: "display", openStart: 7, openEnd: 9, closeStart: 15, closeEnd: 17 },
    ]);
  });

  it("ignores inklayer fenced payloads while reporting an opener before them", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const source = "$$\n" + fence + "inkedmark\ncaption: test\nv1:fake-payload\n" + fence + "\n";
    const scan = scanMathDelimiters(source);
    expect(scan.unmatchedDisplay).toEqual([0]);
    expect(scan.pairs).toEqual([]);
  });

  it("ignores inline code, fenced code, and escaped dollars", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const tick = String.fromCharCode(96);
    const source =
      tick +
      "$inside$" +
      tick +
      " $x$ " +
      String.fromCharCode(92) +
      "$ " +
      "\n" +
      fence +
      "\n$$\n" +
      fence;
    const scan = scanMathDelimiters(source);
    expect(scan.pairs).toHaveLength(1);
    expect(scan.pairs[0].kind).toBe("inline");
    expect(scan.unmatchedDisplay).toEqual([]);
  });

  it("proposes a repair before the next InkedMark fence", () => {
    const fence = String.fromCharCode(96).repeat(3);
    const source = "$$\ntext\n" + fence + "inkedmark\ncaption: test\n" + fence + "\n";
    const proposal = proposeDisplayMathRepair(source);
    expect(proposal).toEqual({ insertionAt: 8, insertion: "$$\n", target: "next-inkedmark" });
  });

  it("proposes an end-of-note repair when no InkedMark fence follows", () => {
    const proposal = proposeDisplayMathRepair("$$\ntext");
    expect(proposal).toEqual({ insertionAt: 7, insertion: "\n$$\n", target: "end-of-note" });
  });
});

describe("math delimiter input guard", () => {
  it("turns a typed display opener into a complete three-line block", () => {
    expect(mathInputAction("", 0, 0, "$$")).toEqual({
      type: "replace",
      from: 0,
      to: 0,
      insert: "$$\n\n$$",
      selectionAnchor: 3,
    });
    expect(mathInputAction("$", 1, 1, "$")).toEqual({
      type: "replace",
      from: 0,
      to: 1,
      insert: "$$\n\n$$",
      selectionAnchor: 3,
    });
  });

  it("does not rewrite an already balanced dm snippet", () => {
    expect(mathInputAction("", 0, 0, "$$\nformula\n$$")).toBeNull();
  });

  it("deletes both display delimiter tokens when any one dollar is removed", () => {
    const source = "$$\nBODY\n$$";
    const scan = scanMathDelimiters(source);
    const pair = scan.pairs[0];
    const positions = [
      { from: pair.openStart, to: pair.openStart + 1 },
      { from: pair.openStart + 1, to: pair.openStart + 2 },
      { from: pair.closeStart, to: pair.closeStart + 1 },
      { from: pair.closeStart + 1, to: pair.closeStart + 2 },
    ];
    for (const selection of positions) {
      const ranges = safeDeletionChanges(source, selection, "forward");
      expect(ranges).not.toBeNull();
      expect(applyRanges(source, ranges ?? [])).toBe("\nBODY\n");
    }
  });

  it("deletes the display delimiters for backward deletion too", () => {
    const source = "$$\nBODY\n$$";
    const scan = scanMathDelimiters(source);
    const pair = scan.pairs[0];
    const ranges = safeDeletionChanges(
      source,
      { from: pair.closeStart + 1, to: pair.closeStart + 1 },
      "backward",
    );
    expect(ranges).not.toBeNull();
    expect(applyRanges(source, ranges ?? [])).toBe("\nBODY\n");
  });

  it("removes an inline formula when its last placeholder character is deleted", () => {
    const source = "$\\,$";
    const close = source.length - 1;
    const ranges = safeDeletionChanges(source, { from: close, to: close }, "backward");
    expect(ranges).toEqual([{ from: 0, to: 4 }]);
    expect(applyRanges(source, ranges ?? [])).toBe("");
  });

  it("preserves inline content when a boundary dollar is deleted", () => {
    const source = "$x$";
    const ranges = safeDeletionChanges(source, { from: 1, to: 1 }, "backward");
    expect(ranges).toEqual([
      { from: 0, to: 1 },
      { from: 2, to: 3 },
    ]);
    expect(applyRanges(source, ranges ?? [])).toBe("x");
  });

  it("removes whitespace-only inline math atomically", () => {
    const source = "$  $";
    const ranges = safeDeletionChanges(source, { from: 3, to: 3 }, "backward");
    expect(ranges).toEqual([{ from: 0, to: 4 }]);
    expect(applyRanges(source, ranges ?? [])).toBe("");
  });
});
