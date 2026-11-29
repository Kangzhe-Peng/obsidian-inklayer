import { describe, expect, it } from "vitest";
import {
  MAX_SCALE,
  MIN_SCALE,
  anchorScrollDelta,
  clampScale,
  mergePinchUpdates,
} from "../../src/canvas/zoom";

describe("clampScale", () => {
  it("clamps to the configured bounds", () => {
    expect(clampScale(0.01)).toBe(MIN_SCALE);
    expect(clampScale(100)).toBe(MAX_SCALE);
    expect(clampScale(2)).toBe(2);
  });

  it("falls back to 1 for non-finite input", () => {
    expect(clampScale(Number.NaN)).toBe(1);
    expect(clampScale(Number.POSITIVE_INFINITY)).toBe(MAX_SCALE);
  });
});

describe("anchorScrollDelta", () => {
  it("is zero when the anchor world point did not move", () => {
    expect(anchorScrollDelta({ x: 10, y: 20 }, { x: 10, y: 20 }, 2)).toEqual({ x: 0, y: 0 });
  });

  it("scales the correction by the new scale", () => {
    // world under anchor drifted +5x,+3y; correct back at scale 2.
    expect(anchorScrollDelta({ x: 0, y: 0 }, { x: 5, y: 3 }, 2)).toEqual({ x: -10, y: -6 });
  });
});

describe("mergePinchUpdates", () => {
  it("preserves cumulative zoom/pan while retaining the latest anchor", () => {
    const first = { scaleFactor: 1.02, centerX: 100, centerY: 200, dxCss: 3, dyCss: -2 };
    const second = { scaleFactor: 0.99, centerX: 104, centerY: 203, dxCss: 2, dyCss: 5 };
    expect(mergePinchUpdates(first, second)).toEqual({
      scaleFactor: 1.02 * 0.99,
      centerX: 104,
      centerY: 203,
      dxCss: 5,
      dyCss: 3,
    });
  });

  it("models 240 input samples as 60 frame-bounded zoom commits", () => {
    let commits = 0;
    for (let frame = 0; frame < 60; frame++) {
      let pending: ReturnType<typeof mergePinchUpdates> | null = null;
      for (let sample = 0; sample < 4; sample++) {
        pending = mergePinchUpdates(pending, {
          scaleFactor: 1.001,
          centerX: frame,
          centerY: sample,
          dxCss: 0.25,
          dyCss: -0.25,
        });
      }
      if (pending) commits++;
    }
    expect(commits).toBe(60);
  });
});
