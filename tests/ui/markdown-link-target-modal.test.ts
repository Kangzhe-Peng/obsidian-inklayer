import { describe, expect, it } from "vitest";
import { collectMarkdownLinkSubpathChoicesFromMarkdown } from "../../src/model/markdown-link-targets";

describe("Markdown link subpath choices", () => {
  it("offers the whole note, nested headings, and block IDs", () => {
    const choices = collectMarkdownLinkSubpathChoicesFromMarkdown(
      "# Main\n\n## Proof\n\nA useful line ^line-1\n\n### Detail\n",
    );
    expect(choices).toEqual([
      { label: "File overview", kind: "file" },
      { label: "Main", subpath: "#Main", kind: "heading", line: 0 },
      { label: "  Proof", subpath: "#Main#Proof", kind: "heading", line: 2 },
      { label: "^line-1", subpath: "#^line-1", kind: "block", line: 4 },
      { label: "    Detail", subpath: "#Main#Proof#Detail", kind: "heading", line: 6 },
    ]);
  });
});
