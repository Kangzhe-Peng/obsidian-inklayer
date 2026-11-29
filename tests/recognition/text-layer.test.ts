import { describe, expect, it } from "vitest";
import {
  hasLegacyTextSection,
  readPageTextSection,
  readPageTextSections,
  readTextSection,
  writePagedTextSections,
  writePageTextSection,
  writeTextSection,
} from "../../src/recognition/text-layer";

describe("text-layer managed section", () => {
  it("returns null when there is no section", () => {
    expect(readTextSection("# Title\n\nSome prose.")).toBeNull();
  });

  it("appends a section, preserving existing prose", () => {
    const body = "# Title\n\nSome prose.";
    const out = writeTextSection(body, "recognized text");
    expect(out).toContain("# Title");
    expect(out).toContain("Some prose.");
    expect(readTextSection(out)).toBe("recognized text");
  });

  it("updates an existing section in place, not the prose", () => {
    const body = writeTextSection("# T\n\nProse.", "first");
    const updated = writeTextSection(body, "second");
    expect(readTextSection(updated)).toBe("second");
    expect(updated).toContain("Prose.");
    // Only one managed section exists.
    expect(updated.match(/inkedmark-text-->/g)?.length).toBe(2);
  });

  it("removes the section when text is blank, keeping prose", () => {
    const body = writeTextSection("# T\n\nProse.", "x");
    const cleared = writeTextSection(body, "   ");
    expect(readTextSection(cleared)).toBeNull();
    expect(cleared).toContain("Prose.");
    expect(cleared).not.toContain("inkedmark-text");
  });

  it("is a no-op writing blank text with no existing section", () => {
    const body = "# T\n\nProse.";
    expect(writeTextSection(body, "")).toBe(body);
  });

  it("preserves multi-line markdown text in the section", () => {
    const text = "Agreed scope with [[Anna]]; ship #q3.\nDiagram on the right.";
    const out = writeTextSection("# T", text);
    expect(readTextSection(out)).toBe(text);
  });

  it("upserts page-specific text without replacing prose or other pages", () => {
    const first = writePageTextSection("# T\n\nProse.", 1, "page one");
    const both = writePageTextSection(first, 2, "page two");
    const updated = writePageTextSection(both, 1, "page one revised");

    expect(updated).toContain("Prose.");
    expect(readPageTextSection(updated, 1)).toBe("page one revised");
    expect(readPageTextSection(updated, 2)).toBe("page two");
    expect(updated.match(/<!--inkedmark-page:1-->/g)).toHaveLength(1);
  });

  it("removes only the requested page and drops an otherwise-empty managed section", () => {
    const both = writePageTextSection(writePageTextSection("# T", 1, "one"), 2, "two");
    const pageTwoOnly = writePageTextSection(both, 1, "");
    expect(readPageTextSection(pageTwoOnly, 1)).toBeNull();
    expect(readPageTextSection(pageTwoOnly, 2)).toBe("two");

    const cleared = writePageTextSection(pageTwoOnly, 2, "");
    expect(readTextSection(cleared)).toBeNull();
    expect(cleared).toContain("# T");
  });

  it("keeps page blocks numerically ordered across 4 → 2 → 4 recognition", () => {
    const pageFourFirst = writePageTextSection("# T\n\nProse.", 4, "four v1");
    const pageTwoSecond = writePageTextSection(pageFourFirst, 2, "two");
    const pageFourUpdated = writePageTextSection(pageTwoSecond, 4, "four v2");

    expect(readPageTextSection(pageFourUpdated, 2)).toBe("two");
    expect(readPageTextSection(pageFourUpdated, 4)).toBe("four v2");
    expect(pageFourUpdated.indexOf("## Page 2")).toBeLessThan(pageFourUpdated.indexOf("## Page 4"));
    expect(pageFourUpdated.match(/<!--inkedmark-page:4-->/g)).toHaveLength(1);
    expect(pageFourUpdated).toContain("Prose.");
  });

  it("detects legacy whole-note text and atomically replaces it with page-only text", () => {
    const legacy = writeTextSection("# T", "legacy combined transcription");
    expect(hasLegacyTextSection(legacy)).toBe(true);
    const paged = writePagedTextSections(legacy, { "2": "two", "1": "one" });
    expect(hasLegacyTextSection(paged)).toBe(false);
    expect(readPageTextSections(paged)).toEqual({ "1": "one", "2": "two" });
    expect(paged).not.toContain("legacy combined transcription");
  });
});
