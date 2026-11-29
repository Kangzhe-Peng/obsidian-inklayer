import { afterEach, describe, expect, it, vi } from "vitest";
import { Renderer } from "../../src/canvas/renderer";
import { defaultPenPresets } from "../../src/ink/presets";
import type { Stroke } from "../../src/model/document";

describe("wet-to-dry commit transition", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps wet ink visible until the display callback after the dry append", () => {
    const events: string[] = [];
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("window", {
      requestAnimationFrame(callback: FrameRequestCallback) {
        frames.push(callback);
        return frames.length;
      },
      cancelAnimationFrame: vi.fn(),
    });

    const wetHead = { classList: { add: () => events.push("hide-head") } };
    const wet = { classList: { add: () => events.push("hide-tail") } };
    const renderer = {
      wetCommitFrame: 0,
      viewport: { scale: 1 },
      appendCommittedStroke: () => events.push("dry"),
      wetHead,
      wet,
    } as unknown as Renderer;
    const stroke = { id: "s1", pts: [0, 0, 0.5] } as Stroke;

    Renderer.prototype.commitWetStroke.call(renderer, stroke, true);
    expect(events).toEqual(["dry"]);
    expect(frames).toHaveLength(1);

    frames[0](16.7);
    expect(events).toEqual(["dry", "hide-head", "hide-tail"]);
  });

  it("gives thin ink one rendered handoff frame before hiding and hard-resetting wet bitmaps", () => {
    const events: string[] = [];
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("window", {
      requestAnimationFrame(callback: FrameRequestCallback) {
        frames.push(callback);
        return frames.length;
      },
      cancelAnimationFrame: vi.fn(),
    });

    const trackedCanvas = (label: string) => {
      let width = 300;
      return {
        get width() {
          return width;
        },
        set width(value: number) {
          width = value;
          events.push(`reset-${label}`);
        },
        classList: {
          add: (name: string) => events.push(`${label}-add-${name}`),
          remove: (name: string) => events.push(`${label}-remove-${name}`),
        },
      };
    };
    const wetHead = trackedCanvas("head");
    const wet = trackedCanvas("tail");
    const style = { ...defaultPenPresets()[0].style, size: 0.83 };
    const stroke = {
      id: "thin",
      color: style.color,
      size: style.size,
      tool: "pen",
      pts: [0, 0, 0.5, 0, 0, 0.5],
      style,
    } as Stroke;
    const renderer = {
      viewport: { scale: 4 },
      highlighterAlpha: 0.14,
      wetCommitFrame: 0,
      wetCachedPointCount: 2,
      wetTailDirty: { x: 0, y: 0, width: 1, height: 1 },
      thinWetBackingDirty: true,
      wetHead,
      wet,
      wetHeadCtx: {},
      wetCtx: {},
      clear: vi.fn(),
      committedPath: () => ({}),
      applyTransform: vi.fn(),
      fillCommittedPath: vi.fn(),
      appendCommittedStroke: () => events.push("dry"),
    } as unknown as Renderer;
    Object.setPrototypeOf(renderer, Renderer.prototype);

    Renderer.prototype.commitWetStroke.call(renderer, stroke, true, 0.83);
    expect(events).toContain("dry");
    expect(events).not.toContain("head-add-inkedmark-wet-hidden");
    expect(frames).toHaveLength(1);

    frames[0](16.7);
    expect(frames).toHaveLength(2);
    expect(events).not.toContain("head-add-inkedmark-wet-hidden");
    expect(events).not.toContain("reset-head");

    frames[1](33.4);
    expect(events).toContain("head-add-inkedmark-wet-hidden");
    expect(events).toContain("reset-head");
    expect(events).toContain("reset-tail");
  });

  it("hard-resets both thin-ink bitmaps when the next stroke starts before handoff completes", () => {
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal("window", { cancelAnimationFrame });
    const resetEvents: string[] = [];
    const trackedCanvas = (label: string) => {
      let width = 300;
      return {
        get width() {
          return width;
        },
        set width(value: number) {
          width = value;
          resetEvents.push(label);
        },
        classList: { add: vi.fn() },
      };
    };
    const renderer = {
      wetCommitFrame: 11,
      wetCachedPointCount: 2,
      wetTailDirty: { x: 0, y: 0, width: 1, height: 1 },
      thinWetBackingDirty: true,
      wetHead: trackedCanvas("head"),
      wet: trackedCanvas("tail"),
      clear: vi.fn(),
    } as unknown as Renderer;
    Object.setPrototypeOf(renderer, Renderer.prototype);

    Renderer.prototype.beginWetStroke.call(renderer);

    expect(cancelAnimationFrame).toHaveBeenCalledWith(11);
    expect(resetEvents).toEqual(["head", "tail"]);
    expect((renderer as unknown as { thinWetBackingDirty: boolean }).thinWetBackingDirty).toBe(
      false,
    );
    expect((renderer as unknown as { wetTailDirty: unknown }).wetTailDirty).toBeNull();
    expect((renderer as unknown as { wetCachedPointCount: number }).wetCachedPointCount).toBe(0);
  });

  it("hard-resets dirty thin-ink bitmaps when wet ink is cancelled", () => {
    const cancelAnimationFrame = vi.fn();
    vi.stubGlobal("window", { cancelAnimationFrame });
    const resetEvents: string[] = [];
    const trackedCanvas = (label: string) => {
      let width = 300;
      return {
        get width() {
          return width;
        },
        set width(value: number) {
          width = value;
          resetEvents.push(label);
        },
        classList: { add: vi.fn() },
      };
    };
    const renderer = {
      wetCommitFrame: 13,
      wetCachedPointCount: 2,
      wetTailDirty: { x: 0, y: 0, width: 1, height: 1 },
      thinWetBackingDirty: true,
      wetHead: trackedCanvas("head"),
      wet: trackedCanvas("tail"),
      clear: vi.fn(),
    } as unknown as Renderer;
    Object.setPrototypeOf(renderer, Renderer.prototype);

    Renderer.prototype.clearWet.call(renderer);

    expect(cancelAnimationFrame).toHaveBeenCalledWith(13);
    expect(resetEvents).toEqual(["head", "tail"]);
    expect((renderer as unknown as { thinWetBackingDirty: boolean }).thinWetBackingDirty).toBe(
      false,
    );
  });

  it("starts the next stroke without clearing the full tail canvas", () => {
    const clear = vi.fn();
    vi.stubGlobal("window", { cancelAnimationFrame: vi.fn() });
    const renderer = {
      wetCommitFrame: 9,
      wetCachedPointCount: 12,
      wetHeadCtx: { canvas: "head" },
      clear,
      wetHead: { classList: { add: vi.fn() } },
      wet: { classList: { add: vi.fn() } },
    } as unknown as Renderer;

    Renderer.prototype.beginWetStroke.call(renderer);

    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(9);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(expect.objectContaining({ canvas: "head" }));
  });

  it("does not clear either wet canvas when no stable head exists", () => {
    const clear = vi.fn();
    vi.stubGlobal("window", { cancelAnimationFrame: vi.fn() });
    const renderer = {
      wetCommitFrame: 0,
      wetCachedPointCount: 0,
      clear,
      wetHead: { classList: { add: vi.fn() } },
      wet: { classList: { add: vi.fn() } },
    } as unknown as Renderer;

    Renderer.prototype.beginWetStroke.call(renderer);

    expect(clear).not.toHaveBeenCalled();
  });
});
