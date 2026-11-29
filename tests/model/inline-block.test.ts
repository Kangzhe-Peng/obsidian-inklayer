import { describe, expect, it } from "vitest";
import {
  buildInlineBlock,
  findInlineBlock,
  findInlineBlockByPayloadOccurrence,
  findInlineBlockForWrite,
  parseInlineBlock,
  replaceInlineBlock,
  scanInlineBlocks,
  updateInlineBlockSource,
} from "../../src/model/inline-block";

describe("parseInlineBlock", () => {
  it("parses caption + payload", () => {
    const block = parseInlineBlock("caption: Quick sketch\nv1:AbCd==");
    expect(block).toEqual({ caption: "Quick sketch", payload: "v1:AbCd==" });
  });

  it("parses payload alone", () => {
    expect(parseInlineBlock("v1:AbCd==")).toEqual({ caption: null, payload: "v1:AbCd==" });
  });

  it("treats an empty caption value as null", () => {
    expect(parseInlineBlock("caption:\nv1:xx").caption).toBeNull();
  });

  it("ignores blank lines and whitespace", () => {
    const block = parseInlineBlock("\n  caption:  Hi  \n\n  v2:zz  \n");
    expect(block).toEqual({ caption: "Hi", payload: "v2:zz" });
  });

  it("returns nulls when nothing matches", () => {
    expect(parseInlineBlock("just some text")).toEqual({ caption: null, payload: null });
  });

  it("keeps only the first payload / caption", () => {
    const block = parseInlineBlock("caption: A\ncaption: B\nv1:one\nv1:two");
    expect(block).toEqual({ caption: "A", payload: "v1:one" });
  });

  it("scans and re-locates duplicate payloads without changing their bytes", () => {
    const note =
      "before\n```inkedmark\ncaption: old\nv2:SAME\n```\nmid\n" +
      "~~~inkedmark\ncaption: second\nv2:SAME\n~~~\nafter";
    const blocks = scanInlineBlocks(note);
    expect(blocks.map((block) => block.payloadOccurrence)).toEqual([0, 1]);
    const second = findInlineBlockByPayloadOccurrence(note, "v2:SAME", 1);
    expect(second?.caption).toBe("second");
    const updated = updateInlineBlockSource(second!.source, second!.payload!, "recognized");
    expect(parseInlineBlock(updated).payload).toBe("v2:SAME");
  });
});


describe("findInlineBlockForWrite", () => {
  it("relocates by a unique payload when the caption and surrounding lines changed", () => {
    const original = "caption: old\nv1:stable";
    const note =
      "# moved\n\n```inkedmark\ncaption: changed by host\nv1:stable\n```\n";
    const match = findInlineBlockForWrite(note, original, { lineStart: 0, lineEnd: 3 });
    expect(match?.strategy).toBe("payload");
    expect(match?.block.caption).toBe("changed by host");
  });

  it("uses the caption or exact hint to disambiguate duplicate payloads", () => {
    const source = "caption: second\nv1:SAME";
    const note =
      "```inkedmark\ncaption: first\nv1:SAME\n```\n" +
      "```inkedmark\ncaption: second\nextra: host\nv1:SAME\n```";
    expect(findInlineBlockForWrite(note, source)?.strategy).toBe("payload-caption");

    const changedCaption = "caption: changed\nv1:SAME";
    expect(
      findInlineBlockForWrite(note, changedCaption, { lineStart: 4, lineEnd: 8 })?.strategy,
    ).toBe("payload-hint");
  });

  it("rejects a replaced payload instead of overwriting an unrelated block", () => {
    const note = "```inkedmark\ncaption: new\nv1:other\n```";
    expect(findInlineBlockForWrite(note, "caption: old\nv1:missing")).toBeNull();
  });

  it("preserves CRLF line endings when replacing only the block interior", () => {
    const note = "before\r\n```inkedmark\r\ncaption: A\r\nv1:old\r\n```\r\nafter\r\n";
    const out = replaceInlineBlock(note, { lineStart: 1, lineEnd: 4 }, "caption: B\nv1:new");
    expect(out).toBe("before\r\n```inkedmark\r\ncaption: B\r\nv1:new\r\n```\r\nafter\r\n");
  });
});

describe("buildInlineBlock", () => {
  it("round-trips through parseInlineBlock", () => {
    const block = buildInlineBlock("v1:PAYLOAD", "My note");
    expect(block.startsWith("```inkedmark\n")).toBe(true);
    expect(block.trimEnd().endsWith("```")).toBe(true);
    expect(parseInlineBlock(block)).toEqual({ caption: "My note", payload: "v1:PAYLOAD" });
  });
});

describe("updateInlineBlockSource", () => {
  it("replaces the payload line and keeps the caption", () => {
    expect(updateInlineBlockSource("caption: Hi\nv1:old", "v1:new")).toBe("caption: Hi\nv1:new");
  });

  it("appends a payload when the block has none", () => {
    expect(updateInlineBlockSource("caption: Hi\n", "v1:new")).toBe("caption: Hi\nv1:new");
    expect(updateInlineBlockSource("", "v1:new")).toBe("v1:new");
  });

  it("replaces or inserts the caption when given", () => {
    expect(updateInlineBlockSource("caption: Hi\nv1:old", "v1:new", "Bye")).toBe(
      "caption: Bye\nv1:new",
    );
    expect(updateInlineBlockSource("v1:old", "v1:new", "Bye")).toBe("caption: Bye\nv1:new");
    expect(updateInlineBlockSource("caption: Hi\nv1:old", "v1:new", "")).toBe("caption: \nv1:new");
    // null leaves an existing caption alone
    expect(updateInlineBlockSource("caption: Hi\nv1:old", "v1:new", null)).toBe(
      "caption: Hi\nv1:new",
    );
  });
});

describe("findInlineBlock / replaceInlineBlock", () => {
  const note =
    "# Title\n\n```inkedmark\ncaption: A\nv1:aaa\n```\n\ntext\n\n~~~inkedmark\nv1:bbb\n~~~\n";

  it("accepts a matching hint", () => {
    const hint = { lineStart: 2, lineEnd: 5 };
    expect(findInlineBlock(note, "caption: A\nv1:aaa", hint)).toEqual(hint);
  });

  it("falls back to scanning when the hint is stale", () => {
    const stale = { lineStart: 0, lineEnd: 3 };
    expect(findInlineBlock(note, "caption: A\nv1:aaa", stale)).toEqual({
      lineStart: 2,
      lineEnd: 5,
    });
    expect(findInlineBlock(note, "v1:bbb")).toEqual({ lineStart: 9, lineEnd: 11 });
  });

  it("returns null when the source is missing or ambiguous", () => {
    expect(findInlineBlock(note, "v1:zzz")).toBeNull();
    const dup = "```inkedmark\nv1:x\n```\n```inkedmark\nv1:x\n```";
    expect(findInlineBlock(dup, "v1:x")).toBeNull();
    // ...unless the hint disambiguates.
    expect(findInlineBlock(dup, "v1:x", { lineStart: 3, lineEnd: 5 })).toEqual({
      lineStart: 3,
      lineEnd: 5,
    });
  });

  it("rewrites only the block interior", () => {
    const out = replaceInlineBlock(note, { lineStart: 2, lineEnd: 5 }, "caption: A\nv1:new");
    expect(out).toBe(note.replace("v1:aaa", "v1:new"));
  });
});
