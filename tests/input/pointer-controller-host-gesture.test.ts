import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isDrawingContact, shouldIsolateHostGesture } from "../../src/input/pointer-controller";

const source = readFileSync(join(process.cwd(), "src", "input", "pointer-controller.ts"), "utf8");

describe("host edge-gesture isolation", () => {
  it("isolates only stylus pointers", () => {
    expect(shouldIsolateHostGesture("pen")).toBe(true);
    expect(shouldIsolateHostGesture("touch")).toBe(false);
    expect(shouldIsolateHostGesture("mouse")).toBe(false);
    expect(shouldIsolateHostGesture("")).toBe(false);
  });

  it("requires tip contact and ignores hover-only pen buttons", () => {
    expect(isDrawingContact("pen", 1, 0)).toBe(true);
    expect(isDrawingContact("pen", 0, 0.2)).toBe(true);
    expect(isDrawingContact("pen", 2, 0)).toBe(false);
    expect(isDrawingContact("pen", 4, 0)).toBe(false);
    expect(isDrawingContact("pen", 0, 0)).toBe(false);
    expect(isDrawingContact("mouse", 0, 0)).toBe(true);
  });

  it("registers the drawing pointer sequence in capture phase", () => {
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      expect(source).toContain(`addEventListener("${type}", this.onPointer`);
    }
    expect(source.match(/this\.onPointer(?:Down|Move|Up|Cancel), true\)/g)).toHaveLength(8);
    expect(source).toContain('addEventListener("pointerrawupdate", this.onPointerRawUpdate, true)');
    expect(source).toContain("sample.timeStamp <= this.lastCommittedTimeStamp");
    expect(source).toContain(
      "!isDrawingContact(sample.pointerType, sample.buttons, sample.pressure)",
    );
  });

  it("stops pen propagation while preserving touch compatibility handling", () => {
    expect(source).toContain("event.stopPropagation()");
    expect(source).toContain("if (!this.penCompatibilityActive && !stylusTouch) return");
    expect(source).toContain('touchType?: string }).touchType === "stylus"');
  });

  it("restores vertical one-finger panning outside the post-pen guard", () => {
    expect(source).toContain("this.callbacks.onPan?.(prev.y - cur.y)");
    expect(source).not.toContain("this.callbacks.onPan?.(prev.x - cur.x");
    expect(source).toContain('role === "pan" || role === "pinch"');
    expect(source).toContain("event.timeStamp");
  });
});
