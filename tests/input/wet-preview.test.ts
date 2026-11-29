import { describe, expect, it } from "vitest";
import type { DiagnosticSample } from "../../src/input/diagnostics";
import {
  IMMEDIATE_WET_POINT_LIMIT,
  shouldRenderWetImmediately,
  visibleWetPoints,
} from "../../src/input/wet-preview";

function predicted(x: number, y: number, timeStamp = 12, pressure = 0.5): DiagnosticSample {
  return {
    x,
    y,
    pressure,
    tiltX: 0,
    tiltY: 0,
    timeStamp,
    pointerType: "pen",
    pointerId: 1,
    buttons: 1,
    twist: 0,
  };
}

describe("visibleWetPoints", () => {
  it("never appends a browser-predicted tail to visible geometry", () => {
    const committed = [10, 10, 0.4, 20, 20, 0.5];
    const result = visibleWetPoints(committed, [predicted(200, 200), predicted(400, 400)]);
    expect(result).toBe(committed);
    expect(result).toEqual([10, 10, 0.4, 20, 20, 0.5]);
    expect(result).not.toContain(200);
    expect(result).not.toContain(400);
  });

  it("draws only the bounded opening of a short stroke synchronously", () => {
    expect(IMMEDIATE_WET_POINT_LIMIT).toBe(8);
    expect(shouldRenderWetImmediately(1)).toBe(true);
    expect(shouldRenderWetImmediately(8)).toBe(true);
    expect(shouldRenderWetImmediately(9)).toBe(false);
    expect(shouldRenderWetImmediately(Number.NaN)).toBe(false);
    expect(shouldRenderWetImmediately(4, "frame")).toBe(false);
  });

  it("caps a forward browser prediction to the configured distance", () => {
    const actual = [predicted(0, 0, 0), predicted(5, 0, 5), predicted(10, 0, 10)];
    const committed = [0, 0, 0.4, 5, 0, 0.5, 10, 0, 0.6];
    const result = visibleWetPoints(committed, [predicted(30, 0, 18, 0.7)], {
      enabled: true,
      maxDistanceWorld: 3,
      actualSamples: actual,
      mapPressure: (pressure) => pressure,
    });
    expect(result.slice(-3)).toEqual([13, 0, 0.7]);
    expect(committed).toHaveLength(12);
  });

  it("rejects browser prediction on a sharp turn", () => {
    const actual = [predicted(0, 0, 0), predicted(5, 0, 5), predicted(5, 5, 10)];
    const committed = [0, 0, 0.4, 5, 0, 0.5, 5, 5, 0.6];
    const result = visibleWetPoints(committed, [predicted(20, 5, 18)], {
      enabled: true,
      maxDistanceWorld: 4,
      actualSamples: actual,
      mapPressure: (pressure) => pressure,
    });
    expect(result).toBe(committed);
  });

  it("uses a short local extrapolation when the browser has no prediction", () => {
    const actual = [predicted(0, 0, 0), predicted(2, 0, 5), predicted(6, 0, 10)];
    const committed = [0, 0, 0.4, 2, 0, 0.5, 6, 0, 0.6];
    const result = visibleWetPoints(committed, [], {
      enabled: true,
      maxDistanceWorld: 3,
      actualSamples: actual,
      mapPressure: (pressure) => pressure,
    });
    expect(result.slice(-3)).toEqual([9, 0, 0.5]);
  });
});
