import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  optionsForStrokeStyle,
  outlineForStroke,
  outlineToSvgPath,
  penOptions,
  strokeRadiusAtPressure,
  strokeOutline,
} from "../../src/ink/freehand";
import { defaultPenPresets } from "../../src/ink/presets";

const style = defaultPenPresets()[0].style;
const options = optionsForStrokeStyle(style);
const legacyOptions = { ...options, geometryVersion: 1 as const };

function projectionSpan(outline: number[][], unitX: number, unitY: number): number {
  const values = outline.map(([x, y]) => x * unitX + y * unitY);
  return Math.max(...values) - Math.min(...values);
}

function outlineBounds(outline: number[][]): {
  width: number;
  height: number;
  centerX: number;
  centerY: number;
} {
  const xs = outline.map(([x]) => x);
  const ys = outline.map(([, y]) => y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    width: maxX - minX,
    height: maxY - minY,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };
}

describe("PerfectFreehandEngine adapter", () => {
  it.each([
    ["single point", [10, 10, 0.5]],
    ["very short", [10, 10, 0.3, 10.01, 10.01, 0.8]],
    ["repeated points", [10, 10, 0.3, 10, 10, 0.6, 10, 10, 0.9]],
    ["zero pressure", [0, 0, 0, 20, 20, 0]],
  ])("renders %s without non-finite geometry", (_name, points) => {
    const outline = strokeOutline(points as number[], options, true);
    expect(outline.length).toBeGreaterThan(0);
    expect(outline.flat().every(Number.isFinite)).toBe(true);
    expect(outlineToSvgPath(outline)).not.toContain("NaN");
    expect(outlineToSvgPath(outline)).not.toContain("Infinity");
  });

  it("produces deterministic geometry across ten replays", () => {
    const points = [0, 0, 0.2, 12, 8, 0.35, 25, 4, 0.7, 40, 18, 0.9];
    const hashes = Array.from({ length: 10 }, () =>
      createHash("sha256")
        .update(outlineToSvgPath(strokeOutline(points, options, true)))
        .digest("hex"),
    );
    expect(new Set(hashes)).toHaveLength(1);
  });

  it("maps pressure mode into perfect-freehand simulation mode", () => {
    expect(penOptions(3, true).simulatePressure).toBe(false);
    expect(penOptions(3, false)).toMatchObject({ thinning: 0, simulatePressure: true });
  });

  it("scales minimum, intermediate and maximum sampled widths by the same factor", () => {
    const reducedBy = 0.22;
    for (const pressure of [0.03, 0.25, 0.5, 0.7, 0.89]) {
      const original = strokeRadiusAtPressure(2.6, 0.75, pressure);
      const reduced = strokeRadiusAtPressure(2.6 * reducedBy, 0.75, pressure);
      expect(reduced / original).toBeCloseTo(reducedBy, 10);

      const originalOutline = strokeOutline(
        [0, 0, pressure, 100, 0, pressure],
        { ...options, size: 2.6 },
        false,
      );
      const reducedOutline = strokeOutline(
        [0, 0, pressure, 100, 0, pressure],
        { ...options, size: 2.6 * reducedBy },
        false,
      );
      const height = (outline: number[][]): number => {
        const ys = outline.map((point) => point[1]);
        return Math.max(...ys) - Math.min(...ys);
      };
      expect(height(reducedOutline) / height(originalOutline)).toBeCloseTo(reducedBy, 8);
    }
  });

  it("bounds a tap dot by pressure width instead of perfect-freehand's synthetic offset", () => {
    const thinOptions = { ...options, size: 0.32 };
    const pressure = 0.4;
    const outline = strokeOutline([10, 10, pressure, 10, 10, pressure], thinOptions, false);
    const xs = outline.map((point) => point[0]);
    const ys = outline.map((point) => point[1]);
    const diameter = strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, pressure) * 2;
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(diameter, 10);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(diameter, 10);
    const maximumDiameter =
      strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, 0.89) * 2;
    expect(diameter).toBeLessThanOrEqual(maximumDiameter);
  });

  it("keeps legacy v1 prefixes on the existing bounded-dot geometry", () => {
    // Anonymized world-space samples recovered from the reboot regression
    // recording. These include stationary taps and tiny pen-down movements.
    const trajectories = [
      [0, 0, 0.514, 0.28, 0.44, 0.447, 0.25, 0.38, 0.447],
      [0, 0, 0.467, 0.03, 0.06, 0.361],
      [0, 0, 0.49, 0.02, 0.12, 0.361, 0.02, 0.12, 0.361],
      [0, 0, 0.58, 0, 0, 0.58],
    ];
    const thinOptions = { ...legacyOptions, size: 0.84756, thinning: 0.62 };
    const maximumRadius = strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, 0.64);

    for (const trajectory of trajectories) {
      for (let length = 3; length <= trajectory.length; length += 3) {
        const prefix = trajectory.slice(0, length);
        for (const complete of [false, true]) {
          const outline = strokeOutline(prefix, thinOptions, complete);
          const maximumDeviation = Math.max(
            ...outline.map(([x, y]) => Math.hypot(x - prefix[0], y - prefix[1])),
          );
          expect(maximumDeviation).toBeLessThanOrEqual(maximumRadius + 1e-10);
          expect(outline.flat().every(Number.isFinite)).toBe(true);
        }
      }
    }
  });

  it("uses the median pressure for a truly stationary v2 tap", () => {
    const thinOptions = { ...options, size: 0.84756, thinning: 0.62 };
    const pressures = [0.1, 0.64, 0.3];
    const outline = strokeOutline(
      pressures.flatMap((pressure) => [10, 10, pressure]),
      thinOptions,
      true,
    );
    const expectedDiameter =
      strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, 0.3) * 2;
    const bounds = outlineBounds(outline);
    expect(outline).toHaveLength(16);
    expect(bounds.width).toBeCloseTo(expectedDiameter, 10);
    expect(bounds.height).toBeCloseTo(expectedDiameter, 10);
  });

  it("prevents the legacy ED5819 size-0.25 single-point explosion in v2", () => {
    const pressure = 0.64;
    const thinOptions = {
      ...options,
      size: 0.25,
      thinning: 0.62,
      geometryVersion: 2 as const,
    };
    const expectedWidth =
      strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, pressure) * 2;
    const dot = strokeOutline([0, 0, pressure], thinOptions, true);
    const line = strokeOutline([0, 0, pressure, 10, 0, pressure], thinOptions, true);
    expect(outlineBounds(dot).width).toBeCloseTo(expectedWidth, 10);
    expect(projectionSpan(line, 0, 1)).toBeCloseTo(expectedWidth, 5);
    expect(outlineBounds(dot).width / projectionSpan(line, 0, 1)).toBeCloseTo(1, 5);
  });

  it.each([
    ["horizontal", 1, 0],
    ["vertical", 0, 1],
    ["diagonal", Math.SQRT1_2, Math.SQRT1_2],
  ])("preserves %s direction for every non-zero short displacement", (_name, unitX, unitY) => {
    const thinOptions = { ...options, size: 1.1237887741096584, thinning: 0.62 };
    const pressure = 0.3;
    const expectedWidth =
      strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, pressure) * 2;
    for (const ratio of [0.01, 0.05, 0.25, 0.75, 1.2]) {
      const length = thinOptions.size * ratio;
      for (const complete of [false, true]) {
        const outline = strokeOutline(
          [0, 0, pressure, unitX * length, unitY * length, pressure],
          thinOptions,
          complete,
        );
        const along = projectionSpan(outline, unitX, unitY);
        const across = projectionSpan(outline, -unitY, unitX);
        expect(outline.length).toBeGreaterThan(16);
        expect(along).toBeGreaterThan(across);
        expect(Math.abs(across - expectedWidth)).toBeLessThanOrEqual(thinOptions.size * 0.002);
      }
    }
  });

  it("keeps pressure widths exact for densified v2 short strokes", () => {
    const thinOptions = { ...options, size: 1.1237887741096584, thinning: 0.62 };
    for (const pressure of [0.1, 0.3, 0.5, 0.64]) {
      const expectedWidth =
        strokeRadiusAtPressure(thinOptions.size, thinOptions.thinning, pressure) * 2;
      const outline = strokeOutline(
        [0, 0, pressure, thinOptions.size * 0.25, 0, pressure],
        thinOptions,
        true,
      );
      expect(projectionSpan(outline, 0, 1)).toBeCloseTo(expectedWidth, 5);
    }
  });

  it("scales v2 short-stroke geometry proportionally across pen sizes", () => {
    const pressure = 0.4;
    const normalized: Array<{ width: number; height: number }> = [];
    for (const size of [0.25, 0.84756, 1.1237887741096584, 2.6]) {
      const outline = strokeOutline(
        [0, 0, pressure, size * 0.5, 0, pressure],
        { ...options, size, thinning: 0.62 },
        true,
      );
      const bounds = outlineBounds(outline);
      normalized.push({ width: bounds.width / size, height: bounds.height / size });
    }
    for (const bounds of normalized.slice(1)) {
      expect(bounds.width).toBeCloseTo(normalized[0].width, 8);
      expect(bounds.height).toBeCloseTo(normalized[0].height, 8);
    }
  });

  it("changes continuously from a stationary dot into a directional v2 stroke", () => {
    const thinOptions = { ...options, size: 1.1237887741096584, thinning: 0.62 };
    const pressure = 0.5;
    const dot = outlineBounds(strokeOutline([0, 0, pressure], thinOptions, true));
    for (const length of [0.001, 0.01, 0.05]) {
      const short = outlineBounds(
        strokeOutline([0, 0, pressure, length, 0, pressure], thinOptions, true),
      );
      expect(short.height).toBeCloseTo(dot.height, 2);
      expect(short.width - dot.width).toBeLessThanOrEqual(length + thinOptions.size * 0.02);
      expect(Math.abs(short.centerY - dot.centerY)).toBeLessThan(thinOptions.size * 0.01);
    }
  });

  it("keeps only the zero-displacement stroke as a dot in the captured short-stroke regression fixture", () => {
    const trajectories = [
      [0, 0, 0.1569, 0, 0, 0.2824],
      [0, 0, 0.4588, 0.15, -0.03, 0.6392, 0.18, -0.05, 0.298],
      [
        0, 0, 0.4431, 0.12, -0.05, 0.6392, 0.21, -0.07, 0.6392, 0.34, -0.1, 0.6392, 0.27, -0.03,
        0.3373,
      ],
      [0, 0, 0.3216, 0.09, 0.01, 0.6392, 0.18, 0.06, 0.5216, 0.16, 0.08, 0.302],
      [
        0, 0, 0.3059, 0.07, 0.09, 0.6392, 0.14, 0.12, 0.6392, 0.2, 0.08, 0.6392, 0.11, -0.03,
        0.5529, 0.09, -0.05, 0.3098,
      ],
    ];
    const thinOptions = { ...options, size: 1.1237887741096584, thinning: 0.62 };
    expect(strokeOutline(trajectories[0], thinOptions, true)).toHaveLength(16);
    for (const trajectory of trajectories.slice(1)) {
      expect(strokeOutline(trajectory, thinOptions, true).length).toBeGreaterThan(16);
    }
  });

  it("outlines a committed stroke through the convenience adapter", () => {
    const outline = outlineForStroke(
      { id: "s1", color: "#000000", size: 3, tool: "pen", pts: [0, 0, 0.5] },
      options,
    );
    expect(outline.flat().every(Number.isFinite)).toBe(true);
  });
});
