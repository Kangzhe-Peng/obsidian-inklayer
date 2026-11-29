import { describe, expect, it } from "vitest";
import {
  CSS_PX_PER_MM,
  cssPxToMm,
  formatThicknessMm,
  referenceThicknessToWorld,
  sliderToThickness,
  thicknessToSlider,
} from "../../src/model/pen-thickness";

describe("pen thickness semantics", () => {
  it("places the 2.8 px legacy default near the useful middle of the pen track", () => {
    const position = thicknessToSlider(2.8, "pen");
    expect(position).toBeGreaterThan(350);
    expect(position).toBeLessThan(600);
    expect(sliderToThickness(position, "pen")).toBeCloseTo(2.8, 1);
  });

  it("shows drawing thickness in millimetres", () => {
    expect(cssPxToMm(CSS_PX_PER_MM)).toBeCloseTo(1, 6);
    expect(formatThicknessMm(2.8)).toBe("0.74 mm");
  });

  it("normalizes PDF fit scale without depending on live zoom", () => {
    expect(referenceThicknessToWorld(2.8, 2.5)).toBeCloseTo(1.12, 6);
  });

  it("applies one uniform scale factor without a thin-pen floor", () => {
    const full = referenceThicknessToWorld(2.8, 2.5);
    const reduced = referenceThicknessToWorld(0.7, 2.5);
    expect(reduced / full).toBeCloseTo(0.25, 10);
  });
});
