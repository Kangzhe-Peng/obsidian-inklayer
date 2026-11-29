import { describe, expect, it } from "vitest";
import {
  WET_INK_BAKE_CHUNK_POINTS,
  WET_INK_OVERLAP_POINTS,
  WET_INK_TAIL_POINTS,
  MIN_CACHEABLE_WET_SCREEN_WIDTH,
  canCacheWetInk,
  needsSynchronizedThinWetInk,
  planWetInkWindow,
  styleOf,
} from "../../src/canvas/renderer";
import { defaultPenPresets } from "../../src/ink/presets";

describe("long-stroke wet ink window", () => {
  it("falls back to exact full rendering for blended tools", () => {
    const pen = defaultPenPresets()[0].style;
    expect(canCacheWetInk(pen)).toBe(true);
    expect(canCacheWetInk({ ...pen, opacity: 0.5 })).toBe(false);
    expect(canCacheWetInk({ ...pen, tool: "highlighter" })).toBe(false);
    expect(canCacheWetInk({ ...pen, freehand: { ...pen.freehand, startTaper: 12 } })).toBe(false);
    expect(canCacheWetInk(pen, MIN_CACHEABLE_WET_SCREEN_WIDTH - 0.01)).toBe(false);
    expect(canCacheWetInk(pen, MIN_CACHEABLE_WET_SCREEN_WIDTH)).toBe(true);
  });

  it("routes opaque pens through the synchronized layer when either width is subpixel", () => {
    const pen = defaultPenPresets()[0].style;
    expect(needsSynchronizedThinWetInk(pen, MIN_CACHEABLE_WET_SCREEN_WIDTH - 0.01)).toBe(true);
    expect(needsSynchronizedThinWetInk(pen, MIN_CACHEABLE_WET_SCREEN_WIDTH)).toBe(false);
    expect(needsSynchronizedThinWetInk(pen, 4, 0.83)).toBe(true);
    expect(needsSynchronizedThinWetInk(pen, 0.83, 2.6)).toBe(true);
    expect(canCacheWetInk(pen, 4, 0.83)).toBe(false);
    expect(canCacheWetInk(pen, 0.83, 2.6)).toBe(false);
    expect(
      needsSynchronizedThinWetInk({ ...pen, opacity: 0.5 }, MIN_CACHEABLE_WET_SCREEN_WIDTH - 0.01),
    ).toBe(false);
    expect(
      needsSynchronizedThinWetInk(
        { ...pen, tool: "highlighter" },
        MIN_CACHEABLE_WET_SCREEN_WIDTH - 0.01,
      ),
    ).toBe(false);
  });

  it("keeps a reference-thin pen synchronized across large zoom factors", () => {
    const pen = { ...defaultPenPresets()[0].style, size: 0.83 };
    for (const screenWidth of [0.42, 0.83, 1.25, 2.5, 4, 8]) {
      expect(needsSynchronizedThinWetInk(pen, screenWidth, 0.83)).toBe(true);
      expect(canCacheWetInk(pen, screenWidth, 0.83)).toBe(false);
    }
  });

  it("uses the global highlighter opacity as a cap for existing stored strokes", () => {
    const highlighter = defaultPenPresets()[3].style;
    const stored = { ...highlighter, opacity: 0.7 };
    expect(
      styleOf(
        {
          id: "h1",
          color: stored.color,
          size: stored.size,
          tool: "highlighter",
          pts: [0, 0, 0.5, 10, 0, 0.5],
          style: stored,
        },
        true,
        0.14,
      ).opacity,
    ).toBe(0.14);
  });

  it("keeps per-frame vector work bounded after the stable head is baked", () => {
    let cached = 0;
    let maxTailWork = 0;
    for (let points = 1; points <= 5000; points += 4) {
      const plan = planWetInkWindow(points, cached);
      if (plan.bakeTo > cached) cached = plan.bakeTo;
      maxTailWork = Math.max(maxTailWork, points - plan.tailFrom);
    }
    expect(cached).toBeGreaterThan(4800);
    expect(maxTailWork).toBeLessThanOrEqual(
      WET_INK_TAIL_POINTS + WET_INK_BAKE_CHUNK_POINTS + WET_INK_OVERLAP_POINTS,
    );
  });

  it("reduces deterministic long-stroke geometry work by at least 90%", () => {
    let cached = 0;
    let fullWork = 0;
    let incrementalWork = 0;
    for (let points = 4; points <= 5000; points += 4) {
      const plan = planWetInkWindow(points, cached);
      fullWork += points;
      incrementalWork += points - plan.tailFrom;
      if (plan.bakeTo > cached) {
        incrementalWork += plan.bakeTo - plan.bakeFrom;
        cached = plan.bakeTo;
      }
    }
    expect(incrementalWork / fullWork).toBeLessThan(0.1);
  });
});
