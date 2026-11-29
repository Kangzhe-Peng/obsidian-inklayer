/**
 * `perfect-freehand` wrapper: pressure-points -> variable-width filled outline,
 * plus an SVG path-data builder for that outline.
 *
 * Pure: returns geometry and path strings only. The DOM-side `Path2D`
 * construction lives in `canvas/renderer.ts`.
 */

import { getStroke } from "perfect-freehand";
import { type Stroke, POINT_STRIDE } from "../model/document";
import type { StrokeGeometryVersion, StrokeStyleSnapshotV1 } from "../model/stroke-style";

export interface FreehandOptions {
  /** Base stroke width. */
  size: number;
  /** How much pressure affects width (0 = constant width). */
  thinning: number;
  /** Outline smoothing. */
  smoothing: number;
  /** Input streamlining (jitter reduction). */
  streamline: number;
  /** When false, real per-point pressure drives width. */
  simulatePressure: boolean;
  startTaper: number;
  endTaper: number;
  geometryVersion: StrokeGeometryVersion;
}

/** Sensible defaults for a pen at the given size. */
export function penOptions(size: number, usePressure: boolean): FreehandOptions {
  return {
    size,
    thinning: usePressure ? 0.6 : 0,
    smoothing: 0.5,
    streamline: 0.5,
    simulatePressure: !usePressure,
    startTaper: 0,
    endTaper: 0,
    geometryVersion: 1,
  };
}

export function optionsForStrokeStyle(style: StrokeStyleSnapshotV1): FreehandOptions {
  return {
    size: style.size,
    thinning: style.freehand.thinning,
    smoothing: style.freehand.smoothing,
    streamline: style.freehand.streamline,
    simulatePressure: !style.pressure.enabled,
    startTaper: style.freehand.startTaper,
    endTaper: style.freehand.endTaper,
    geometryVersion: style.freehand.geometryVersion ?? 1,
  };
}

/** Convert a flat point buffer into `perfect-freehand`'s `[x, y, p][]` form. */
export function toInputPoints(pts: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i + POINT_STRIDE - 1 < pts.length; i += POINT_STRIDE) {
    out.push([pts[i], pts[i + 1], pts[i + 2]]);
  }
  return out;
}

const DOT_SEGMENTS = 16;
const CANONICAL_FREEHAND_SIZE = 16;
const MIN_DIRECTIONAL_POINTS = 5;

/** Exact perfect-freehand pressure radius, kept public for proportional-width tests. */
export function strokeRadiusAtPressure(size: number, thinning: number, pressure: number): number {
  const normalizedPressure = Math.min(1, Math.max(0, pressure));
  return Math.max(0.01, size * (0.5 - thinning * (0.5 - normalizedPressure)));
}

function pressureDot(x: number, y: number, pressure: number, options: FreehandOptions): number[][] {
  const radius = strokeRadiusAtPressure(options.size, options.thinning, pressure);
  return Array.from({ length: DOT_SEGMENTS }, (_, index) => {
    const angle = (index / DOT_SEGMENTS) * Math.PI * 2;
    return [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
  });
}

function legacyShortStrokeDot(pts: readonly number[], options: FreehandOptions): number[][] | null {
  if (pts.length < 3) return null;
  let travel = 0;
  for (let index = 3; index + 2 < pts.length; index += POINT_STRIDE) {
    travel += Math.hypot(pts[index] - pts[index - 3], pts[index + 1] - pts[index - 2]);
  }
  // perfect-freehand converts a tap into a synthetic point one world unit
  // away. For subpixel pens that artificial segment is wider than the maximum
  // pressure-controlled line. Replace only its own short-stroke/dot case.
  if (travel >= options.size) return null;
  const x = pts[0];
  const y = pts[1];
  const pressure = Number.isFinite(pts[2]) ? pts[2] : 0.5;
  return pressureDot(x, y, pressure, options);
}

function medianPressure(points: readonly number[][]): number {
  const values = points
    .map((point) => point[2])
    .filter((pressure): pressure is number => Number.isFinite(pressure))
    .map((pressure) => Math.min(1, Math.max(0, pressure)))
    .sort((a, b) => a - b);
  if (values.length === 0) return 0.5;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

/** Remove coordinate duplicates without losing the latest pressure at that position. */
function collapseConsecutivePoints(points: readonly number[][]): number[][] {
  const collapsed: number[][] = [];
  for (const point of points) {
    const current = [point[0], point[1], Number.isFinite(point[2]) ? point[2] : 0.5];
    const previous = collapsed[collapsed.length - 1];
    if (previous && previous[0] === current[0] && previous[1] === current[1]) {
      previous[2] = current[2];
    } else {
      collapsed.push(current);
    }
  }
  return collapsed;
}

/** Preserve every real vertex while adding pressure-aware midpoints for perfect-freehand. */
function densifyDirectionalPoints(points: readonly number[][]): number[][] {
  const dense = points.map((point) => point.slice(0, 3));
  while (dense.length < MIN_DIRECTIONAL_POINTS) {
    let longestIndex = -1;
    let longestDistance = -1;
    for (let index = 0; index + 1 < dense.length; index++) {
      const distance = Math.hypot(
        dense[index + 1][0] - dense[index][0],
        dense[index + 1][1] - dense[index][1],
      );
      if (distance > longestDistance) {
        longestDistance = distance;
        longestIndex = index;
      }
    }
    if (longestIndex < 0 || !(longestDistance > 0)) break;
    const from = dense[longestIndex];
    const to = dense[longestIndex + 1];
    dense.splice(longestIndex + 1, 0, [
      (from[0] + to[0]) / 2,
      (from[1] + to[1]) / 2,
      (from[2] + to[2]) / 2,
    ]);
  }
  return dense;
}

function perfectFreehandOutline(
  points: number[][],
  options: FreehandOptions,
  complete: boolean,
  size = options.size,
  taperScale = 1,
): number[][] {
  return getStroke(points, {
    size,
    thinning: options.thinning,
    smoothing: options.smoothing,
    streamline: options.streamline,
    simulatePressure: options.simulatePressure,
    start: { taper: options.startTaper * taperScale },
    end: { taper: options.endTaper * taperScale },
    last: complete,
  });
}

function normalizedDirectionalOutline(
  points: readonly number[][],
  options: FreehandOptions,
  complete: boolean,
): number[][] {
  if (!(options.size > 0) || points.length < 2) return [];
  const dense = densifyDirectionalPoints(points);
  const originX = dense[0][0];
  const originY = dense[0][1];
  const normalization = CANONICAL_FREEHAND_SIZE / options.size;
  const normalized = dense.map(([x, y, pressure]) => [
    (x - originX) * normalization,
    (y - originY) * normalization,
    pressure,
  ]);
  const outline = perfectFreehandOutline(
    normalized,
    options,
    complete,
    CANONICAL_FREEHAND_SIZE,
    normalization,
  );
  return outline.map(([x, y]) => [x / normalization + originX, y / normalization + originY]);
}

function geometryV2Outline(
  pts: readonly number[],
  options: FreehandOptions,
  complete: boolean,
): number[][] {
  const input = toInputPoints(pts as number[]);
  if (input.length === 0) return [];
  const directional = collapseConsecutivePoints(input);
  if (directional.length === 1) {
    return pressureDot(directional[0][0], directional[0][1], medianPressure(input), options);
  }
  return normalizedDirectionalOutline(directional, options, complete);
}

/**
 * Outline polygon (array of `[x, y]`) for a stroke's points.
 * `complete` marks the stroke as finished (proper end cap); pass `false` while
 * the stroke is still wet for a cleaner leading edge.
 */
export function strokeOutline(
  pts: number[],
  options: FreehandOptions,
  complete = true,
): number[][] {
  if (options.geometryVersion === 2) return geometryV2Outline(pts, options, complete);
  const dot = legacyShortStrokeDot(pts, options);
  if (dot) return dot;
  return perfectFreehandOutline(toInputPoints(pts), options, complete);
}

/** Convenience: outline for a committed {@link Stroke}. */
export function outlineForStroke(
  stroke: Stroke,
  options: FreehandOptions,
  complete = true,
): number[][] {
  return strokeOutline(stroke.pts, options, complete);
}

/**
 * Build SVG path data from an outline polygon using quadratic segments through
 * edge midpoints (the canonical `perfect-freehand` smoothing). Suitable for
 * `new Path2D(data)`.
 */
export function outlineToSvgPath(outline: number[][]): string {
  const len = outline.length;
  if (len < 2) return "";

  const parts: string[] = [];
  const [firstX, firstY] = outline[0];
  parts.push(`M ${firstX.toFixed(2)} ${firstY.toFixed(2)} Q`);

  for (let i = 0; i < len; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % len];
    parts.push(
      `${x0.toFixed(2)} ${y0.toFixed(2)} ${((x0 + x1) / 2).toFixed(2)} ${((y0 + y1) / 2).toFixed(2)}`,
    );
  }

  parts.push("Z");
  return parts.join(" ");
}
