import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Renderer } from "../../src/canvas/renderer";
import { defaultPenPresets } from "../../src/ink/presets";

class FakePath2D {
  constructor(readonly data?: string) {}
}

function fakeCanvas(clearRect = vi.fn()): {
  canvas: HTMLCanvasElement;
  clearRect: ReturnType<typeof vi.fn>;
} {
  const context = {
    setTransform: vi.fn(),
    clearRect,
    save: vi.fn(),
    restore: vi.fn(),
    fill: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  const canvas = {
    width: 0,
    height: 0,
    style: {},
    classList: { add: vi.fn(), remove: vi.fn() },
    getContext: () => context,
  } as unknown as HTMLCanvasElement;
  return { canvas, clearRect };
}

describe("wet tail dirty rectangle", () => {
  beforeEach(() => vi.stubGlobal("Path2D", FakePath2D));
  afterEach(() => vi.unstubAllGlobals());

  it("clears only the previous live-tail region between frames", () => {
    const dry = fakeCanvas();
    const head = fakeCanvas();
    const tail = fakeCanvas();
    const renderer = new Renderer(dry.canvas, head.canvas, tail.canvas, true);
    renderer.resize(1000, 700, 3);
    renderer.setViewport({ scrollY: 0, scale: 1, width: 1024 });
    const style = defaultPenPresets()[0].style;

    renderer.renderWet([100, 100, 0.5, 110, 105, 0.6], style, 2);
    expect(tail.clearRect).not.toHaveBeenCalled();

    renderer.renderWet([100, 100, 0.5, 115, 108, 0.6], style, 2);
    expect(tail.clearRect).toHaveBeenCalledTimes(1);
    const [, , width, height] = tail.clearRect.mock.calls[0] as number[];
    expect(width).toBeLessThan(3000);
    expect(height).toBeLessThan(2100);
  });

  it("keeps reference-thin live ink off the desynchronized tail after zooming in", () => {
    const dry = fakeCanvas();
    const head = fakeCanvas();
    const tail = fakeCanvas();
    const renderer = new Renderer(dry.canvas, head.canvas, tail.canvas, true);
    renderer.resize(1000, 700, 3);
    renderer.setViewport({ scrollY: 0, scale: 4, width: 1024 });
    const style = { ...defaultPenPresets()[0].style, size: 0.83 };

    renderer.renderWet([100, 100, 0.4], style, 1, 0.83);
    expect(head.clearRect).toHaveBeenLastCalledWith(0, 0, 3000, 2100);
    expect(tail.clearRect).not.toHaveBeenCalled();
    renderer.renderWet([100, 100, 0.4, 108, 102, 0.45], style, 2, 0.83);
    expect(head.clearRect).toHaveBeenLastCalledWith(0, 0, 3000, 2100);
    expect(tail.clearRect).not.toHaveBeenCalled();
  });
});
