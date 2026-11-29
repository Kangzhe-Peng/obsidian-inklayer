import type { DiagnosticSample } from "./diagnostics";

/** Opening samples are cheap enough to draw synchronously for short strokes. */
export const IMMEDIATE_WET_POINT_LIMIT = 8;
export const DEFAULT_PREDICTION_DISTANCE_PX = 3;
export const MIN_PREDICTION_DISTANCE_PX = 2;
export const MAX_PREDICTION_DISTANCE_PX = 4;

export type WetPreviewScheduling = "hybrid" | "frame";

export function shouldRenderWetImmediately(
  pointCount: number,
  scheduling: WetPreviewScheduling = "hybrid",
): boolean {
  return (
    scheduling === "hybrid" &&
    Number.isFinite(pointCount) &&
    pointCount >= 0 &&
    pointCount <= IMMEDIATE_WET_POINT_LIMIT
  );
}

export interface WetPredictionOptions {
  enabled: boolean;
  /** Spatial cap in world units (caller converts the CSS-pixel setting by zoom). */
  maxDistanceWorld: number;
  /** Recent measured samples, chronologically ordered; never persisted here. */
  actualSamples: readonly DiagnosticSample[];
  /** Convert raw device pressure to the active pen's mapped pressure. */
  mapPressure: (pressure: number) => number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function direction(
  from: Pick<DiagnosticSample, "x" | "y">,
  to: Pick<DiagnosticSample, "x" | "y">,
): { x: number; y: number; length: number } | null {
  const x = to.x - from.x;
  const y = to.y - from.y;
  const length = Math.hypot(x, y);
  return length > 1e-4 ? { x: x / length, y: y / length, length } : null;
}

function lastDistinctDirection(samples: readonly DiagnosticSample[]): {
  previous: DiagnosticSample;
  latest: DiagnosticSample;
  unitX: number;
  unitY: number;
  distance: number;
  dt: number;
  turnTrust: number;
} | null {
  if (samples.length < 2) return null;
  const latest = samples[samples.length - 1];
  let previousIndex = samples.length - 2;
  let current = direction(samples[previousIndex], latest);
  while (!current && previousIndex > 0) {
    previousIndex -= 1;
    current = direction(samples[previousIndex], latest);
  }
  if (!current) return null;
  const previous = samples[previousIndex];
  const dt = latest.timeStamp - previous.timeStamp;
  if (!Number.isFinite(dt) || dt <= 0 || dt > 50) return null;

  let turnTrust = 1;
  if (previousIndex > 0) {
    const before = direction(samples[previousIndex - 1], previous);
    if (before) {
      const cosine = before.x * current.x + before.y * current.y;
      // Disable prediction on a sharp reversal and gradually shorten it on a turn.
      turnTrust = clamp((cosine - 0.35) / 0.65, 0, 1);
    }
  }
  return {
    previous,
    latest,
    unitX: current.x,
    unitY: current.y,
    distance: current.length,
    dt,
    turnTrust,
  };
}

function appendPoint(
  target: number[],
  x: number,
  y: number,
  rawPressure: number,
  fallbackPressure: number,
  mapPressure: (pressure: number) => number,
): void {
  const pressure = rawPressure > 0 ? mapPressure(rawPressure) : fallbackPressure;
  target.push(x, y, pressure);
}

/**
 * Add a bounded preview-only tail. Browser prediction is preferred, but is
 * rejected on sharp turns and capped spatially/time-wise. A short local
 * velocity extrapolation fills the gap when the browser supplies no usable
 * prediction. Neither path mutates committed input.
 */
export function visibleWetPoints(
  committed: number[],
  browserPredicted: readonly DiagnosticSample[] = [],
  options?: WetPredictionOptions,
): number[] {
  if (!options?.enabled || committed.length < 6) return committed;
  const motion = lastDistinctDirection(options.actualSamples);
  if (!motion || motion.turnTrust <= 0) return committed;

  const maxDistance = Math.max(0, options.maxDistanceWorld) * motion.turnTrust;
  if (maxDistance <= 1e-4) return committed;
  const baseX = committed[committed.length - 3];
  const baseY = committed[committed.length - 2];
  const fallbackPressure = committed[committed.length - 1];
  // InkSurface passes StrokeBuilder.points(), which is already a disposable
  // copy. Append in place to avoid cloning a long live stroke every frame.
  const result = committed;

  // W3C leaves the prediction horizon/algorithm to the user agent. Accept only
  // the furthest candidate inside a short horizon and the current direction.
  let browserPoint: DiagnosticSample | null = null;
  for (const candidate of browserPredicted) {
    const horizon = candidate.timeStamp - motion.latest.timeStamp;
    if (!Number.isFinite(horizon) || horizon < 0 || horizon > 20) continue;
    const projected = direction({ x: baseX, y: baseY }, candidate);
    if (!projected) continue;
    const cosine = projected.x * motion.unitX + projected.y * motion.unitY;
    if (cosine < 0.7) continue;
    browserPoint = candidate;
  }
  if (browserPoint) {
    const vector = direction({ x: baseX, y: baseY }, browserPoint);
    if (vector) {
      const distance = Math.min(vector.length, maxDistance);
      appendPoint(
        result,
        baseX + vector.x * distance,
        baseY + vector.y * distance,
        browserPoint.pressure,
        fallbackPressure,
        options.mapPressure,
      );
      return result;
    }
  }

  // Local fallback: at most 8 ms ahead, shortened when the pen is decelerating.
  const speed = motion.distance / motion.dt;
  if (speed < 0.01) return committed;
  let speedTrust = 1;
  const samples = options.actualSamples;
  if (samples.length >= 3) {
    const before = samples[samples.length - 3];
    const previousMotion = direction(before, motion.previous);
    const previousDt = motion.previous.timeStamp - before.timeStamp;
    if (previousMotion && previousDt > 0) {
      const previousSpeed = previousMotion.length / previousDt;
      if (previousSpeed > 0) speedTrust = clamp(speed / previousSpeed, 0.25, 1);
    }
  }
  const distance = Math.min(maxDistance, speed * 8 * speedTrust);
  if (distance < 0.1) return committed;
  appendPoint(
    result,
    baseX + motion.unitX * distance,
    baseY + motion.unitY * distance,
    motion.latest.pressure,
    fallbackPressure,
    options.mapPressure,
  );
  return result;
}
