import { describe, expect, it, vi } from "vitest";
import type { Stroke } from "../../src/model/document";
import { recognizePagesSequentially } from "../../src/recognition/page-batch";
import type { RecognitionProvider, RecognitionRequest } from "../../src/recognition/provider";

function stroke(id: string, y: number): Stroke {
  return { id, color: "#000", size: 2, tool: "pen", pts: [0, y, 0.5, 10, y, 0.5] };
}

describe("page recognition batch", () => {
  it("submits three non-empty pages as three ordered provider calls", async () => {
    const recognize = vi.fn(async ({ pageNumber }: RecognitionRequest) => ({
      text: `page ${pageNumber}`,
      confidence: 0.9,
    }));
    const provider = { id: "test", requiresNetwork: true, recognize } as RecognitionProvider;
    const result = await recognizePagesSequentially(provider, [
      { pageNumber: 1, strokes: [stroke("a", 10)] },
      { pageNumber: 2, strokes: [stroke("b", 20)] },
      { pageNumber: 3, strokes: [stroke("c", 30)] },
    ]);

    expect(recognize).toHaveBeenCalledTimes(3);
    expect(recognize.mock.calls.map(([request]) => request.pageNumber)).toEqual([1, 2, 3]);
    expect(recognize.mock.calls.map(([request]) => request.strokes[0].id)).toEqual(["a", "b", "c"]);
    expect(result.updates.map((item) => item.pageNumber)).toEqual([1, 2, 3]);
  });

  it("skips unchanged pages, avoids calls for empty pages, and continues after failure", async () => {
    const recognize = vi.fn(async ({ pageNumber }: RecognitionRequest) => {
      if (pageNumber === 3) throw new Error("provider failed");
      return { text: `page ${pageNumber}`, confidence: 0.9 };
    });
    const provider = { id: "test", requiresNetwork: true, recognize } as RecognitionProvider;
    const first = [stroke("same", 10)];
    const hashResult = await recognizePagesSequentially(provider, [
      { pageNumber: 1, strokes: first },
    ]);
    recognize.mockClear();

    const result = await recognizePagesSequentially(
      provider,
      [
        { pageNumber: 1, strokes: first },
        { pageNumber: 2, strokes: [] },
        { pageNumber: 3, strokes: [stroke("bad", 30)] },
        { pageNumber: 4, strokes: [stroke("good", 40)] },
      ],
      { "1": hashResult.updates[0].hash },
    );

    expect(result.skipped).toEqual([1]);
    expect(result.updates.find((item) => item.pageNumber === 2)?.text).toBe("");
    expect(result.failures).toEqual([{ pageNumber: 3, message: "provider failed" }]);
    expect(recognize.mock.calls.map(([request]) => request.pageNumber)).toEqual([3, 4]);
  });
});
