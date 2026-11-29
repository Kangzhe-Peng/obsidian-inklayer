import { describe, expect, it, vi } from "vitest";
import { PointerController } from "../../src/input/pointer-controller";

type Listener = (event: Event) => void;

class FakeElement {
  readonly listeners = new Map<string, Listener>();
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.set(type, listener as Listener);
  }
  removeEventListener(): void {}
  setPointerCapture(): void {}
  hasPointerCapture(): boolean {
    return true;
  }
  releasePointerCapture(): void {}
  fire(type: string, event: PointerEvent): void {
    this.listeners.get(type)?.(event);
  }
}

function pointer(
  type: string,
  timeStamp: number,
  x: number,
  extras: Partial<PointerEvent> = {},
): PointerEvent {
  return {
    type,
    pointerId: 7,
    pointerType: "pen",
    clientX: x,
    clientY: 10,
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    buttons: 1,
    timeStamp,
    cancelable: type !== "pointerrawupdate",
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    getCoalescedEvents: () => [],
    getPredictedEvents: () => [],
    ...extras,
  } as unknown as PointerEvent;
}

describe("pointerrawupdate input source", () => {
  it("ignores a hover-only barrel-button pointerdown", () => {
    const element = new FakeElement();
    const onStart = vi.fn();
    const controller = new PointerController(
      element as unknown as HTMLElement,
      (x, y) => ({ x, y }),
      {
        onStart,
        onMove: vi.fn(),
        onEnd: vi.fn(),
        onCancel: vi.fn(),
      },
    );
    controller.attach();

    element.fire(
      "pointerdown",
      pointer("pointerdown", 1, 10, { buttons: 2, pressure: 0 }),
    );

    expect(onStart).not.toHaveBeenCalled();
  });

  it("commits raw samples once and keeps later pointermove prediction preview-only", () => {
    const element = new FakeElement();
    const moves: Array<{ committed: number[]; predicted: number[] }> = [];
    const controller = new PointerController(
      element as unknown as HTMLElement,
      (x, y) => ({ x, y }),
      {
        onStart: vi.fn(),
        onMove: (committed, predicted) =>
          moves.push({
            committed: committed.map((sample) => sample.timeStamp),
            predicted: predicted.map((sample) => sample.timeStamp),
          }),
        onEnd: vi.fn(),
        onCancel: vi.fn(),
      },
      { usePointerRawUpdate: true },
    );
    controller.attach();

    element.fire("pointerdown", pointer("pointerdown", 1, 0));
    const measured = pointer("pointerrawupdate", 2, 4);
    element.fire(
      "pointerrawupdate",
      pointer("pointerrawupdate", 2, 4, { getCoalescedEvents: () => [measured] }),
    );
    const predicted = pointer("pointermove", 4, 8);
    element.fire(
      "pointermove",
      pointer("pointermove", 2, 4, {
        getCoalescedEvents: () => [measured],
        getPredictedEvents: () => [predicted],
      }),
    );

    expect(moves).toEqual([
      { committed: [2], predicted: [] },
      { committed: [], predicted: [4] },
    ]);
  });

  it("rejects Huawei-style non-contact raw tails and accepts the real pointermove fallback", () => {
    const element = new FakeElement();
    const moves: Array<{ committed: number[]; x: number[] }> = [];
    const controller = new PointerController(
      element as unknown as HTMLElement,
      (x, y) => ({ x, y }),
      {
        onStart: vi.fn(),
        onMove: (committed) =>
          moves.push({
            committed: committed.map((sample) => sample.timeStamp),
            x: committed.map((sample) => sample.x),
          }),
        onEnd: vi.fn(),
        onCancel: vi.fn(),
      },
      { usePointerRawUpdate: true },
    );
    controller.attach();

    element.fire("pointerdown", pointer("pointerdown", 1, 10));
    const badA = pointer("pointerrawupdate", 2, 20, { buttons: 0, pressure: 0 });
    const badB = pointer("pointerrawupdate", 3, 220, { buttons: 0, pressure: 0 });
    element.fire(
      "pointerrawupdate",
      pointer("pointerrawupdate", 3, 220, {
        buttons: 0,
        pressure: 0,
        getCoalescedEvents: () => [badA, badB],
      }),
    );
    const realA = pointer("pointermove", 2, 20);
    const realB = pointer("pointermove", 3, 24);
    element.fire(
      "pointermove",
      pointer("pointermove", 3, 24, { getCoalescedEvents: () => [realA, realB] }),
    );

    expect(moves).toEqual([
      { committed: [], x: [] },
      { committed: [2, 3], x: [20, 24] },
    ]);
  });

  it("rejects non-contact pointermove tails from a hover-capable pen", () => {
    const element = new FakeElement();
    const moves: number[][] = [];
    const controller = new PointerController(
      element as unknown as HTMLElement,
      (x, y) => ({ x, y }),
      {
        onStart: vi.fn(),
        onMove: (committed) => moves.push(committed.map((sample) => sample.timeStamp)),
        onEnd: vi.fn(),
        onCancel: vi.fn(),
      },
    );
    controller.attach();

    element.fire("pointerdown", pointer("pointerdown", 1, 10));
    const contact = pointer("pointermove", 2, 20);
    const hoverTail = pointer("pointermove", 3, 220, { buttons: 0, pressure: 0 });
    element.fire(
      "pointermove",
      pointer("pointermove", 3, 220, {
        buttons: 0,
        pressure: 0,
        getCoalescedEvents: () => [contact, hoverTail],
      }),
    );

    expect(moves).toEqual([[2]]);
  });
});
