import { describe, expect, it } from "vitest";
import { isPrimaryStylusButtonPress } from "../../src/input/stylus-shortcuts";

describe("vivo Pencil primary-button shortcut", () => {
  it("accepts the Android BTN_STYLUS secondary-button mapping", () => {
    expect(isPrimaryStylusButtonPress("pen", 2, 2)).toBe(true);
    expect(isPrimaryStylusButtonPress("pen", -1, 2)).toBe(true);
  });

  it("rejects nib contact, the second barrel button, and non-pen input", () => {
    expect(isPrimaryStylusButtonPress("pen", 0, 1)).toBe(false);
    expect(isPrimaryStylusButtonPress("pen", 5, 32)).toBe(false);
    expect(isPrimaryStylusButtonPress("mouse", 2, 2)).toBe(false);
  });
});
