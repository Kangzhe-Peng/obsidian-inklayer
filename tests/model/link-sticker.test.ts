import { describe, expect, it } from "vitest";
import {
  formatLinkStickerBacklink,
  LINK_STICKER_MIN_HEIGHT,
  LINK_STICKER_MIN_WIDTH,
  linkStickerAnchor,
  linkStickerBounds,
  linkStickerHitByPoint,
  linkStickerIdFromSubpath,
  rewriteLinkStickerBacklinks,
  rewriteLinkStickerTargetPaths,
  type LinkStickerV1,
} from "../../src/model/link-sticker";

const sticker: LinkStickerV1 = {
  id: "lnk-ab12",
  target: { path: "Notes/Topology.md", label: "Topology" },
  x: 20,
  y: 40,
  width: 180,
  height: 68,
  sourceObjectIds: ["s1", "s2"],
};

describe("link sticker geometry", () => {
  it("allows the compact icon-only sticker to shrink to about one-third scale", () => {
    expect(LINK_STICKER_MIN_WIDTH).toBeLessThanOrEqual(40);
    expect(LINK_STICKER_MIN_HEIGHT).toBeLessThanOrEqual(24);
  });
  it("uses the persisted world-space rectangle for hit testing", () => {
    expect(linkStickerBounds(sticker)).toEqual({ minX: 20, minY: 40, maxX: 200, maxY: 108 });
    expect(linkStickerHitByPoint(sticker, 20, 40)).toBe(true);
    expect(linkStickerHitByPoint(sticker, 205, 40)).toBe(false);
    expect(linkStickerHitByPoint(sticker, 205, 40, 5)).toBe(true);
  });
});

describe("link sticker Obsidian backlink", () => {
  it("formats a vault-root wiki link with a virtual block anchor", () => {
    expect(formatLinkStickerBacklink("Ink/Chapter 1.ink.md", sticker, 3)).toBe(
      "[[Ink/Chapter 1.ink#^mathink-link-lnk-ab12|Topology ↔ handwriting · p.3]]",
    );
  });

  it("round-trips supported subpath spellings and rejects unrelated anchors", () => {
    expect(linkStickerAnchor("LNK ab12")).toBe("^mathink-link-lnk-ab12");
    expect(linkStickerIdFromSubpath("#^mathink-link-lnk-ab12")).toBe("lnk-ab12");
    expect(linkStickerIdFromSubpath("^mathink-link-lnk-ab12")).toBe("lnk-ab12");
    expect(linkStickerIdFromSubpath({ type: "block", id: "mathink-link-lnk-ab12" })).toBe(
      "lnk-ab12",
    );
    expect(linkStickerIdFromSubpath("#^ordinary-block")).toBeNull();
  });

  it("rewrites only the persisted target paths and preserves target subpaths", () => {
    const doc = {
      linkStickers: [{ ...sticker, target: { ...sticker.target, subpath: "#Proof" } }],
    };
    expect(rewriteLinkStickerTargetPaths(doc, "Notes\\Topology.md", "Notes/Topology 2.md")).toBe(1);
    expect(doc.linkStickers[0].target).toEqual({
      path: "Notes/Topology 2.md",
      label: "Topology",
      subpath: "#Proof",
    });
  });

  it("rewrites copied handwriting backlinks without changing aliases or anchors", () => {
    const source =
      "[[Ink/Chapter 1.ink#^mathink-link-lnk-ab12|Topology ↔ handwriting · p.3]]\n" +
      "[[Other.ink#^mathink-link-lnk-ab12|leave this]]";
    expect(rewriteLinkStickerBacklinks(source, "Ink/Chapter 1.ink.md", "Ink/Renamed.ink.md")).toBe(
      "[[Ink/Renamed.ink#^mathink-link-lnk-ab12|Topology ↔ handwriting · p.3]]\n" +
        "[[Other.ink#^mathink-link-lnk-ab12|leave this]]",
    );
  });
});
