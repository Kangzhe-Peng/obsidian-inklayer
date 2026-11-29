import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Renderer } from "../../src/canvas/renderer";
import type { InkDocument, Stroke } from "../../src/model/document";
import { defaultPenPresets } from "../../src/ink/presets";

const createdPathData: Array<string | undefined> = [];

class FakePath2D {
  readonly children: FakePath2D[] = [];
  constructor(readonly data?: string) {
    createdPathData.push(data);
  }
  addPath(path: FakePath2D): void {
    this.children.push(path);
  }
}

class FakeClassList {
  add(): void {}
  remove(): void {}
}

function fakeCanvas(fill: ReturnType<typeof vi.fn>): HTMLCanvasElement {
  const context = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    fill,
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    setLineDash: vi.fn(),
    strokeRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  return {
    width: 0,
    height: 0,
    style: {},
    classList: new FakeClassList(),
    getContext: () => context,
  } as unknown as HTMLCanvasElement;
}

function stroke(id: string, y: number, tool: "pen" | "highlighter" = "pen"): Stroke {
  const preset = defaultPenPresets()[0].style;
  return {
    id,
    color: preset.color,
    size: preset.size,
    tool,
    pts: [10, y, 0.5, 30, y + 4, 0.6],
    style: {
      ...preset,
      tool,
      opacity: tool === "highlighter" ? 0.4 : 1,
    },
  };
}

function document(strokes: Stroke[]): InkDocument {
  return {
    version: 2,
    view: { scrollY: 0, width: 1024, scale: 1 },
    regions: [{ id: "r1", kind: "ink", strokes }],
  };
}

describe("fixed-page vector render cache", () => {
  beforeEach(() => {
    createdPathData.length = 0;
    vi.stubGlobal("Path2D", FakePath2D);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("batches consecutive opaque pen paths and draws only visible pages", () => {
    const fill = vi.fn();
    const renderer = new Renderer(
      fakeCanvas(fill),
      fakeCanvas(vi.fn()),
      fakeCanvas(vi.fn()),
      false,
    );
    renderer.resize(100, 100, 1);
    const doc = document([
      ...Array.from({ length: 80 }, (_, index) => stroke(`p0-${index}`, 20 + index)),
      ...Array.from({ length: 60 }, (_, index) => stroke(`p1-${index}`, 1420 + index)),
    ]);

    renderer.setViewport({ scrollY: 0, scale: 1, width: 1024 });
    renderer.renderDocument(doc, true);
    expect(fill).toHaveBeenCalledTimes(1);

    renderer.setViewport({ scrollY: 1400, scale: 1, width: 1024 });
    renderer.renderDocument(doc, true);
    expect(fill).toHaveBeenCalledTimes(2);
  });

  it("keeps blended highlighter strokes as separate draws", () => {
    const fill = vi.fn();
    const renderer = new Renderer(
      fakeCanvas(fill),
      fakeCanvas(vi.fn()),
      fakeCanvas(vi.fn()),
      false,
    );
    renderer.resize(100, 100, 1);
    renderer.setViewport({ scrollY: 0, scale: 1, width: 1024 });
    renderer.renderDocument(
      document([stroke("h1", 20, "highlighter"), stroke("h2", 30, "highlighter")]),
      true,
    );
    expect(fill).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a cached Path2D across geometry versions", () => {
    const renderer = new Renderer(
      fakeCanvas(vi.fn()),
      fakeCanvas(vi.fn()),
      fakeCanvas(vi.fn()),
      false,
    );
    renderer.resize(100, 100, 1);
    renderer.setViewport({ scrollY: 0, scale: 1, width: 1024 });
    const item = stroke("versioned", 20);

    renderer.appendCommittedStroke(item, true);
    const afterV2 = createdPathData.filter((data) => data !== undefined).length;
    if (!item.style) throw new Error("Test stroke is missing its style snapshot.");
    item.style.freehand.geometryVersion = 1;
    renderer.appendCommittedStroke(item, true);
    const afterV1 = createdPathData.filter((data) => data !== undefined).length;

    expect(afterV2).toBe(1);
    expect(afterV1).toBe(2);
  });
});
