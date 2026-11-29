/** Pure helpers for turning stylus pressure samples into a portable preset range. */

import { clamp01 } from "./pressure";

export interface PressureSampleSummary {
  count: number;
  min: number;
  p05: number;
  median: number;
  p95: number;
  max: number;
}

function quantile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * clamp01(fraction);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  const mix = position - lower;
  return sorted[lower] * (1 - mix) + sorted[upper] * mix;
}

/** Ignore pointer-up zeroes and invalid browser values before computing robust percentiles. */
export function summarizePressureSamples(samples: readonly number[]): PressureSampleSummary | null {
  const sorted = samples
    .filter((value) => Number.isFinite(value) && value > 0 && value <= 1)
    .slice()
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return {
    count: sorted.length,
    min: sorted[0],
    p05: quantile(sorted, 0.05),
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

function roundHundredth(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Recommend a forgiving input window from real writing, leaving a small margin
 * around P05/P95 so one unusually light or heavy stroke does not dominate it.
 */
export function recommendPressureInputRange(
  samples: readonly number[],
): { inputMin: number; inputMax: number } | null {
  const summary = summarizePressureSamples(samples);
  if (!summary || summary.count < 20) return null;
  let inputMin = roundHundredth(clamp01(summary.p05 - 0.02));
  let inputMax = roundHundredth(clamp01(summary.p95 + 0.02));
  if (inputMax - inputMin < 0.1) {
    const center = (inputMin + inputMax) / 2;
    inputMin = roundHundredth(clamp01(center - 0.05));
    inputMax = roundHundredth(clamp01(center + 0.05));
  }
  if (inputMax <= inputMin) return null;
  return { inputMin, inputMax };
}
