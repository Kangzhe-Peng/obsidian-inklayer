import { describe, expect, it } from "vitest";
import { recommendPressureInputRange, summarizePressureSamples } from "../../src/ink/calibration";

describe("stylus pressure calibration", () => {
  it("ignores pointer-up zeroes and invalid samples", () => {
    const summary = summarizePressureSamples([0, Number.NaN, -1, 0.2, 0.5, 0.9, 2]);
    expect(summary).toMatchObject({ count: 3, min: 0.2, median: 0.5, max: 0.9 });
  });

  it("uses robust writing percentiles with a safety margin", () => {
    const samples = Array.from({ length: 100 }, (_, index) => (index + 1) / 100);
    expect(recommendPressureInputRange(samples)).toEqual({ inputMin: 0.04, inputMax: 0.97 });
  });

  it("requires enough real samples to avoid a misleading calibration", () => {
    expect(recommendPressureInputRange([0.2, 0.5, 0.9])).toBeNull();
  });

  it("keeps nearly constant-pressure hardware usable", () => {
    const samples = Array.from({ length: 30 }, () => 0.5);
    expect(recommendPressureInputRange(samples)).toEqual({ inputMin: 0.45, inputMax: 0.55 });
  });
});
