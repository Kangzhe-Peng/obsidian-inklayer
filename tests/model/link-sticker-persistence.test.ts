import { describe, expect, it } from "vitest";
import {
  AddLinkSticker,
  ClearRegion,
  MoveCanvasObjects,
  RemoveCanvasObjects,
  ReplaceLinkStickers,
} from "../../src/model/commands";
import { documentBounds, emptyDocument } from "../../src/model/document";
import { deflateToBase64 } from "../../src/model/compress";
import {
  buildInkFile,
  decodeDocument,
  encodeDocument,
  rewriteInkFileLinkStickerTargets,
} from "../../src/model/serialize";
import type { LinkStickerV1 } from "../../src/model/link-sticker";

const sticker: LinkStickerV1 = {
  id: "lnk-one",
  target: { path: "Notes/Topology.md", label: "Topology", subpath: "#Definitions" },
  x: 120,
  y: 260,
  width: 184,
  height: 68,
  sourceObjectIds: ["s1", "img-2"],
};

describe("link sticker persistence", () => {
  it("round-trips target, geometry, source association and optional subpath", () => {
    const doc = emptyDocument(900);
    doc.linkStickers = [sticker];
    expect(decodeDocument(encodeDocument(doc)).linkStickers).toEqual([sticker]);
  });

  it("drops unsafe Markdown paths, undersized geometry and duplicate ids", () => {
    const payload = `v2:${deflateToBase64(
      JSON.stringify({
        view: { width: 900 },
        regions: [{ strokes: [] }],
        meta: {
          linkStickers: [
            sticker,
            { ...sticker, target: { path: "../Secrets.md", label: "Unsafe" }, id: "bad-path" },
            { ...sticker, width: 20, id: "too-small" },
            { ...sticker, target: { path: "Notes/Other.md", label: "Duplicate" } },
          ],
        },
      }),
    )}`;
    expect(decodeDocument(payload).linkStickers).toEqual([sticker]);
  });

  it("rewrites a complete compressed sidecar while preserving its Markdown body", () => {
    const doc = emptyDocument(900);
    doc.linkStickers = [sticker];
    const source = buildInkFile("# Keep this prose", doc);
    const renamed = rewriteInkFileLinkStickerTargets(
      source,
      "Notes/Topology.md",
      "Notes/Renamed.md",
    );
    expect(renamed).toContain("# Keep this prose");
    expect(
      decodeDocument(renamed.match(/%%inkedmark\n([\s\S]*?)\n%%/)?.[1] ?? "").linkStickers,
    ).toEqual([{ ...sticker, target: { ...sticker.target, path: "Notes/Renamed.md" } }]);
  });

  it("allows a sticker without sourceObjectIds for a blank page target", () => {
    const doc = emptyDocument();
    doc.linkStickers = [{ ...sticker, sourceObjectIds: undefined }];
    const restored = decodeDocument(encodeDocument(doc));
    expect(restored.linkStickers?.[0]).toEqual({ ...sticker, sourceObjectIds: undefined });
  });

  it("includes sticker geometry in document bounds", () => {
    const doc = emptyDocument();
    doc.linkStickers = [sticker];
    expect(documentBounds(doc)).toEqual({ minX: 120, minY: 260, maxX: 304, maxY: 328 });
  });
});

describe("link sticker undoable commands", () => {
  it("adds, moves, replaces, removes and clears stickers without full-document snapshots", () => {
    const doc = emptyDocument();
    const add = new AddLinkSticker(sticker);
    add.apply(doc);
    expect(doc.linkStickers).toEqual([sticker]);

    const move = new MoveCanvasObjects(new Set([sticker.id]), 30, -10);
    move.apply(doc);
    expect(doc.linkStickers?.[0]).toMatchObject({ x: 150, y: 250 });
    move.invert(doc);
    expect(doc.linkStickers?.[0]).toMatchObject({ x: 120, y: 260 });

    const resized = { ...sticker, target: { ...sticker.target }, width: 240, height: 88 };
    const replace = new ReplaceLinkStickers([sticker], [resized]);
    replace.apply(doc);
    expect(doc.linkStickers?.[0]).toMatchObject({ width: 240, height: 88 });
    replace.invert(doc);
    expect(doc.linkStickers?.[0]).toMatchObject({ width: 184, height: 68 });

    const remove = new RemoveCanvasObjects(new Set([sticker.id]));
    remove.apply(doc);
    expect(doc.linkStickers).toEqual([]);
    remove.invert(doc);
    expect(doc.linkStickers).toEqual([sticker]);

    const clear = new ClearRegion();
    clear.apply(doc);
    expect(doc.linkStickers).toEqual([]);
    clear.invert(doc);
    expect(doc.linkStickers).toEqual([sticker]);

    add.invert(doc);
    expect(doc.linkStickers).toEqual([]);
  });
});
