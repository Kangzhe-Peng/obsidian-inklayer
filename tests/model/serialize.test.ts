import { describe, expect, it } from "vitest";
import { deflateToBase64 } from "../../src/model/compress";
import {
  type CanvasImage,
  type InkDocument,
  type Stroke,
  emptyDocument,
} from "../../src/model/document";
import {
  DEFAULT_FREEHAND_CONFIG,
  DEFAULT_PRESSURE_CONFIG,
  type StrokeStyleSnapshotV1,
} from "../../src/model/stroke-style";
import {
  SerializeError,
  buildInkFile,
  decodeDocument,
  dequantizePts,
  encodeDocument,
  isSafeImagePath,
  parseManagedCanvasImages,
  parseInkFile,
  quantizePts,
  splitFrontmatter,
} from "../../src/model/serialize";

function makeDoc(strokes: Stroke[]): InkDocument {
  const doc = emptyDocument(1024);
  doc.regions[0].strokes = strokes;
  return doc;
}

const sampleStroke: Stroke = {
  id: "s1",
  color: "#1971c2",
  size: 5,
  tool: "pen",
  pts: [12.043, 5.51, 0.5, 12.09, 5.532, 0.78, 100.001, 200.999, 1],
};

const sampleImage: CanvasImage = {
  id: "img-one",
  path: "./Note.assets/img-one.png",
  alt: "Geometry diagram",
  x: 120,
  y: 80,
  width: 640,
  height: 360,
  originalWidth: 1280,
  originalHeight: 720,
};

const sampleStyle: StrokeStyleSnapshotV1 = {
  version: 1,
  color: "#1971c2",
  size: 5,
  tool: "pen",
  opacity: 0.86,
  pressure: { ...DEFAULT_PRESSURE_CONFIG, curve: "hard", gamma: 1.4 },
  freehand: { ...DEFAULT_FREEHAND_CONFIG, smoothing: 0.72, startTaper: 8 },
};

describe("quantization", () => {
  it("round-trips points within the quantization tolerance", () => {
    const restored = dequantizePts(quantizePts(sampleStroke.pts));
    for (let i = 0; i < sampleStroke.pts.length; i += 3) {
      expect(restored[i]).toBeCloseTo(sampleStroke.pts[i], 2);
      expect(restored[i + 1]).toBeCloseTo(sampleStroke.pts[i + 1], 2);
      expect(restored[i + 2]).toBeCloseTo(sampleStroke.pts[i + 2], 2);
    }
  });

  it("clamps pressure into 0..255 when quantizing", () => {
    const q = quantizePts([0, 0, 2, 1, 1, -0.5]);
    expect(q[2]).toBe(255);
    expect(q[5]).toBe(0);
  });
});

describe("document payload", () => {
  it("encodes with a v2 prefix", () => {
    expect(encodeDocument(makeDoc([sampleStroke])).startsWith("v2:")).toBe(true);
  });

  it("round-trips a document (modulo quantization)", () => {
    const doc = makeDoc([sampleStroke]);
    const decoded = decodeDocument(encodeDocument(doc));
    expect(decoded.regions).toHaveLength(1);
    const s = decoded.regions[0].strokes[0];
    expect(s.id).toBe("s1");
    expect(s.color).toBe("#1971c2");
    expect(s.size).toBe(5);
    expect(s.tool).toBe("pen");
    expect(s.pts[0]).toBeCloseTo(12.043, 2);
    expect(s.pts[2]).toBeCloseTo(0.5, 2);
  });

  it("preserves highlighter tool through a round-trip", () => {
    const hl: Stroke = { ...sampleStroke, id: "s2", tool: "highlighter" };
    const decoded = decodeDocument(encodeDocument(makeDoc([hl])));
    expect(decoded.regions[0].strokes[0].tool).toBe("highlighter");
  });

  it("round-trips a complete per-stroke style snapshot", () => {
    const styled: Stroke = { ...sampleStroke, style: sampleStyle };
    const restored = decodeDocument(encodeDocument(makeDoc([styled]))).regions[0].strokes[0];
    expect(restored.style).toEqual(sampleStyle);
  });

  it("round-trips geometry v2 without inventing it for legacy snapshots", () => {
    const v2: StrokeStyleSnapshotV1 = {
      ...sampleStyle,
      pressure: { ...sampleStyle.pressure },
      freehand: { ...sampleStyle.freehand, geometryVersion: 2 },
    };
    const restoredV2 = decodeDocument(encodeDocument(makeDoc([{ ...sampleStroke, style: v2 }])))
      .regions[0].strokes[0];
    expect(restoredV2.style?.freehand.geometryVersion).toBe(2);

    const legacy: StrokeStyleSnapshotV1 = {
      ...sampleStyle,
      pressure: { ...sampleStyle.pressure },
      freehand: { ...sampleStyle.freehand },
    };
    delete legacy.freehand.geometryVersion;
    const restoredLegacy = decodeDocument(
      encodeDocument(makeDoc([{ ...sampleStroke, style: legacy }])),
    ).regions[0].strokes[0];
    expect(restoredLegacy.style?.freehand.geometryVersion).toBeUndefined();
  });

  it("keeps legacy v1 strokes readable without inventing a stored snapshot", () => {
    const payload = `v1:${deflateToBase64(
      JSON.stringify({ regions: [{ strokes: [{ ...sampleStroke, pts: [0, 0, 128] }] }] }),
    )}`;
    const restored = decodeDocument(payload).regions[0].strokes[0];
    expect(restored.color).toBe(sampleStroke.color);
    expect(restored.style).toBeUndefined();
  });

  it("round-trips the recognizedHash and omits it when absent", () => {
    const doc = makeDoc([sampleStroke]);
    doc.recognizedHash = "abc123";
    expect(decodeDocument(encodeDocument(doc)).recognizedHash).toBe("abc123");

    const bare = makeDoc([sampleStroke]);
    expect(decodeDocument(encodeDocument(bare)).recognizedHash).toBeUndefined();
  });

  it("round-trips current-page recognition hashes and rejects malformed entries", () => {
    const doc = makeDoc([sampleStroke]);
    doc.recognizedPageHashes = { "1": "page-one", "3": "page-three" };
    expect(decodeDocument(encodeDocument(doc)).recognizedPageHashes).toEqual(
      doc.recognizedPageHashes,
    );

    const payload = `v2:${deflateToBase64(
      JSON.stringify({
        regions: [],
        meta: { recognizedPageHashes: { "1": "ok", "0": "bad", x: "bad", "2": 42 } },
      }),
    )}`;
    expect(decodeDocument(payload).recognizedPageHashes).toEqual({ "1": "ok" });
  });

  it("persists locked paper geometry independently of environment defaults", () => {
    const doc = makeDoc([sampleStroke]);
    doc.paper = {
      version: 1,
      template: "ruled",
      spacing: 38,
      originX: 0,
      originY: 12,
      color: "#fff4d6",
      locked: true,
    };
    const restored = decodeDocument(encodeDocument(doc));
    expect(restored.paper).toEqual(doc.paper);
  });

  it("round-trips independent PDF page geometry in the sidecar payload", () => {
    const doc = makeDoc([sampleStroke]);
    doc.pdf = {
      version: 1,
      path: "Books/mixed-sizes.pdf",
      fingerprint: "pdf-fingerprint",
      pageGap: 24,
      pages: [
        {
          index: 0,
          width: 612,
          height: 792,
          rotation: 0,
          view: [0, 0, 612, 792],
          userUnit: 1,
        },
        {
          index: 1,
          width: 420,
          height: 595,
          rotation: 90,
          view: [0, 0, 595, 420],
          userUnit: 1,
        },
      ],
    };
    const restored = decodeDocument(encodeDocument(doc));
    expect(restored.pdf).toEqual(doc.pdf);
  });

  it("round-trips the optional PDF page memory and rejects invalid values", () => {
    const doc = makeDoc([]);
    doc.view.pageIndex = 7;
    expect(decodeDocument(encodeDocument(doc)).view.pageIndex).toBe(7);

    const payload = `v2:${deflateToBase64(
      JSON.stringify({
        view: { pageIndex: -1 },
        regions: [{ strokes: [] }],
      }),
    )}`;
    expect(decodeDocument(payload).view.pageIndex).toBeUndefined();

    const fractional = `v2:${deflateToBase64(
      JSON.stringify({
        view: { pageIndex: 1.5 },
        regions: [{ strokes: [] }],
      }),
    )}`;
    expect(decodeDocument(fractional).view.pageIndex).toBeUndefined();
  });

  it("round-trips positioned image attachments", () => {
    const doc = makeDoc([]);
    doc.images = [sampleImage];
    expect(decodeDocument(encodeDocument(doc)).images).toEqual([sampleImage]);
  });

  it("round-trips page bookmarks and rejects malformed bookmark records", () => {
    const doc = makeDoc([]);
    doc.pageBookmarks = [
      { id: "bookmark-1", pageIndex: 3, name: "Important theorem" },
      { id: "bookmark-2", pageIndex: 8, name: "Exercises" },
    ];
    expect(decodeDocument(encodeDocument(doc)).pageBookmarks).toEqual(doc.pageBookmarks);

    const payload = `v2:${deflateToBase64(
      JSON.stringify({
        view: { width: 800 },
        regions: [{ strokes: [] }],
        meta: {
          pageBookmarks: [
            { id: "ok", pageIndex: 1, name: "Valid" },
            { id: "negative", pageIndex: -1, name: "Bad" },
            { id: "ok", pageIndex: 2, name: "Duplicate id" },
          ],
        },
      }),
    )}`;
    expect(decodeDocument(payload).pageBookmarks).toEqual([
      { id: "ok", pageIndex: 1, name: "Valid" },
    ]);
  });

  it("migrates pre-color paper metadata to theme-adaptive paper", () => {
    const payload = `v2:${deflateToBase64(
      JSON.stringify({
        version: 2,
        view: { scrollY: 0, width: 1024, scale: 1 },
        meta: {
          paper: {
            version: 1,
            template: "ruled",
            spacing: 32,
            originX: 0,
            originY: 0,
            locked: true,
          },
        },
        regions: [{ id: "r1", kind: "ink", strokes: [] }],
      }),
    )}`;
    expect(decodeDocument(payload).paper?.color).toBe("theme");
  });
});

describe("decode error handling", () => {
  it("throws SerializeError on a missing version prefix", () => {
    expect(() => decodeDocument("not-a-payload")).toThrow(SerializeError);
  });

  it("throws SerializeError on a non-numeric version", () => {
    expect(() => decodeDocument("vX:abcd")).toThrow(SerializeError);
  });

  it("throws SerializeError on corrupt compressed data", () => {
    expect(() => decodeDocument("v1:@@@@")).toThrow(SerializeError);
  });

  it("rejects a validly compressed future document before migration", () => {
    const payload = `v3:${deflateToBase64(JSON.stringify({ version: 3, regions: [] }))}`;
    expect(() => decodeDocument(payload)).toThrow(/unsupported future document version 3/);
  });

  it("throws SerializeError when the payload is not JSON", () => {
    const payload = `v1:${deflateToBase64("this is not json")}`;
    expect(() => decodeDocument(payload)).toThrow(SerializeError);
  });

  it("throws SerializeError when the payload JSON is not an object", () => {
    const payload = `v1:${deflateToBase64("123")}`;
    expect(() => decodeDocument(payload)).toThrow(SerializeError);
  });
});

describe("decode degrades safely", () => {
  function payloadFor(value: unknown): string {
    return `v1:${deflateToBase64(JSON.stringify(value))}`;
  }

  it("fills defaults for missing view and stroke fields", () => {
    const doc = decodeDocument(payloadFor({ regions: [{ strokes: [{ pts: [1, 2, 100] }] }] }));
    expect(doc.view).toEqual({ scrollY: 0, width: 1024, scale: 1 });
    const s = doc.regions[0].strokes[0];
    expect(s.id).toBe("s1");
    expect(s.color).toBe("#1a1a1a");
    expect(s.size).toBe(3);
    expect(s.tool).toBe("pen");
  });

  it("synthesizes a region when regions is absent", () => {
    const doc = decodeDocument(payloadFor({ view: { width: 800 } }));
    expect(doc.regions).toHaveLength(1);
    expect(doc.view.width).toBe(800);
  });

  it("drops a trailing partial point so length stays a multiple of three", () => {
    const doc = decodeDocument(
      payloadFor({ regions: [{ strokes: [{ pts: [1, 2, 100, 9, 9] }] }] }),
    );
    expect(doc.regions[0].strokes[0].pts).toHaveLength(3);
  });

  it("skips strokes that are not objects", () => {
    const doc = decodeDocument(
      payloadFor({ regions: [{ strokes: [null, 42, { pts: [0, 0, 0] }] }] }),
    );
    expect(doc.regions[0].strokes).toHaveLength(1);
  });
});

describe("ink file split / build", () => {
  const body =
    "---\ninkedmark: true\ninkedmark-version: 1\n---\n\n# Notes\n\nSome typed prose with [[a link]].";

  it("round-trips body and document through build -> parse", () => {
    const file = buildInkFile(body, makeDoc([sampleStroke]));
    const parsed = parseInkFile(file);
    expect(parsed.body).toBe(body);
    expect(parsed.doc).not.toBeNull();
    expect(parsed.doc?.regions[0].strokes[0].id).toBe("s1");
  });

  it("returns the whole markdown and a null doc when no block is present", () => {
    const parsed = parseInkFile("# Just markdown\n\nNo ink here.");
    expect(parsed.doc).toBeNull();
    expect(parsed.body).toContain("Just markdown");
  });

  it("keeps the body and drops an unreadable block", () => {
    const parsed = parseInkFile("# Title\n\n%%inkedmark\nv1:@@@garbage@@@\n%%\n");
    expect(parsed.doc).toBeNull();
    expect(parsed.body).toContain("Title");
    expect(parsed.body).not.toContain("inkedmark");
  });

  it("buildInkFile emits a fenced data comment block", () => {
    const file = buildInkFile("# T", makeDoc([]));
    expect(file).toMatch(/%%inkedmark\nv2:[A-Za-z0-9+/=]+\n%%/);
  });

  it("projects canvas images as standard AI-readable Markdown plus layout metadata", () => {
    const doc = makeDoc([]);
    doc.images = [sampleImage];
    const file = buildInkFile("# Diagram", doc);
    expect(file).toContain("![Geometry diagram](<./Note.assets/img-one.png>)");
    expect(file).toContain("<!-- mathink:image");
    const parsed = parseInkFile(file);
    expect(parsed.doc?.images).toEqual([sampleImage]);
    expect(parseManagedCanvasImages(parsed.body)).toEqual([sampleImage]);
  });

  it("preserves ordinary Markdown images and rejects unsafe managed paths", () => {
    const ordinary = "![external](https://example.com/image.png)";
    expect(buildInkFile(ordinary, makeDoc([]))).toContain(ordinary);
    expect(isSafeImagePath("./assets/image.png")).toBe(true);
    expect(isSafeImagePath("../secret.png")).toBe(false);
    expect(isSafeImagePath("C:/secret.png")).toBe(false);
    expect(isSafeImagePath("https://example.com/image.png")).toBe(false);
  });

  it("does not remove malformed layout comments from user-authored Markdown", () => {
    const malformed =
      '![keep](<./assets/keep.png>)\n<!-- mathink:image {"version":1,"x":"bad"} -->';
    expect(buildInkFile(malformed, makeDoc([]))).toContain(malformed);
  });
});

describe("splitFrontmatter", () => {
  it("separates frontmatter from prose", () => {
    const body = "---\ninkedmark: true\ntags: [a]\n---\n\n# Title\n\nProse.";
    const { frontmatter, prose } = splitFrontmatter(body);
    expect(frontmatter).toBe("---\ninkedmark: true\ntags: [a]\n---\n");
    expect(prose).toBe("\n# Title\n\nProse.");
  });

  it("returns empty frontmatter when there is none", () => {
    const { frontmatter, prose } = splitFrontmatter("# Title\n\nProse.");
    expect(frontmatter).toBe("");
    expect(prose).toBe("# Title\n\nProse.");
  });

  it("recombines to the original body", () => {
    const body = "---\na: 1\n---\n# T\ntext";
    const { frontmatter, prose } = splitFrontmatter(body);
    expect(frontmatter + prose).toBe(body);
  });
});
