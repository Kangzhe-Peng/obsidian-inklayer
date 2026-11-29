import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMPACT_TAB_HEIGHT,
  DEFAULT_COMPACT_VIEW_HEADER_HEIGHT,
  normalizeCompactTabHeight,
  normalizeCompactViewHeaderHeight,
} from "../../src/model/compact-chrome";

describe("compact Obsidian chrome settings", () => {
  it("keeps the deployed compact defaults", () => {
    expect(DEFAULT_COMPACT_TAB_HEIGHT).toBe(30);
    expect(DEFAULT_COMPACT_VIEW_HEADER_HEIGHT).toBe(28);
  });

  it("clamps unsafe or malformed custom heights", () => {
    expect(normalizeCompactTabHeight(20)).toBe(26);
    expect(normalizeCompactTabHeight(100)).toBe(64);
    expect(normalizeCompactTabHeight("bad")).toBe(30);
    expect(normalizeCompactViewHeaderHeight(20)).toBe(24);
    expect(normalizeCompactViewHeaderHeight(100)).toBe(64);
    expect(normalizeCompactViewHeaderHeight("bad")).toBe(28);
  });
});
