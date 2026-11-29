/**
 * Encode/decode between an {@link InkDocument} and its on-disk representation,
 * and between a full `*.ink.md` file and (markdown body + document).
 *
 * On-disk payload: `v<version>:` + base64(deflate(JSON)). Points are
 * quantized to integers (x/y at 1/100 px, pressure at 1/255) inside the JSON.
 * The round-trip is lossless modulo that quantization.
 *
 * Pure: no DOM, no Obsidian.
 */

import { BLOCK_LABEL, SCHEMA_VERSION } from "../constants";
import { deflateToBase64, inflateFromBase64 } from "./compress";
import {
  type CanvasImage,
  type InkDocument,
  type PageBookmarkV1,
  type Region,
  type Stroke,
  type Tool,
  type ViewState,
  POINT_STRIDE,
} from "./document";
import { normalizePaperWidth } from "./paper-layout";
import { normalizePdfSource, type PdfSourceV1 } from "./pdf-document";
import {
  LINK_STICKER_MIN_HEIGHT,
  LINK_STICKER_MIN_WIDTH,
  rewriteLinkStickerTargetPaths,
  type LinkStickerV1,
} from "./link-sticker";
import type { FreehandConfigV1, PressureConfigV1, StrokeStyleSnapshotV1 } from "./stroke-style";
import { normalizePageTemplateConfig, type PageTemplateConfigV1 } from "./page-template";

const XY_SCALE = 100;
const PRESSURE_SCALE = 255;

/** Raised for any malformed payload so callers can degrade to an empty doc. */
export class SerializeError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "SerializeError";
  }
}

// --- Point quantization -----------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Quantize world-space float points to compact integers for storage. */
export function quantizePts(pts: number[]): number[] {
  const out = new Array<number>(pts.length);
  for (let i = 0; i < pts.length; i += POINT_STRIDE) {
    out[i] = Math.round(pts[i] * XY_SCALE);
    out[i + 1] = Math.round(pts[i + 1] * XY_SCALE);
    out[i + 2] = clamp(Math.round(pts[i + 2] * PRESSURE_SCALE), 0, PRESSURE_SCALE);
  }
  return out;
}

/** Reconstitute float world-space points from quantized integers. */
export function dequantizePts(pts: number[]): number[] {
  const out = new Array<number>(pts.length);
  for (let i = 0; i < pts.length; i += POINT_STRIDE) {
    out[i] = pts[i] / XY_SCALE;
    out[i + 1] = pts[i + 1] / XY_SCALE;
    out[i + 2] = pts[i + 2] / PRESSURE_SCALE;
  }
  return out;
}

// --- Document <-> payload ----------------------------------------------------

interface StoredStroke {
  id: string;
  color: string;
  size: number;
  tool: string;
  pts: number[];
  style?: StrokeStyleSnapshotV1;
}

interface StoredRegion {
  id: string;
  kind: string;
  strokes: StoredStroke[];
}

interface StoredDocument {
  version: number;
  view: ViewState;
  regions: StoredRegion[];
  /** Optional metadata (additive; absent in older files). */
  meta?: {
    recognizedHash?: string;
    recognizedPageHashes?: Record<string, string>;
    paper?: PageTemplateConfigV1;
    images?: CanvasImage[];
    linkStickers?: LinkStickerV1[];
    pdf?: PdfSourceV1;
    pageBookmarks?: PageBookmarkV1[];
  };
}

function toStored(doc: InkDocument): StoredDocument {
  const meta = {
    ...(doc.recognizedHash ? { recognizedHash: doc.recognizedHash } : {}),
    ...(doc.recognizedPageHashes && Object.keys(doc.recognizedPageHashes).length > 0
      ? { recognizedPageHashes: { ...doc.recognizedPageHashes } }
      : {}),
    ...(doc.paper ? { paper: { ...doc.paper } } : {}),
    ...(doc.images && doc.images.length > 0
      ? { images: doc.images.map((image) => ({ ...image })) }
      : {}),
    ...(doc.linkStickers && doc.linkStickers.length > 0
      ? {
          linkStickers: doc.linkStickers.map((sticker) => ({
            ...sticker,
            target: { ...sticker.target },
            sourceObjectIds: sticker.sourceObjectIds ? [...sticker.sourceObjectIds] : undefined,
          })),
        }
      : {}),
    ...(doc.pdf
      ? {
          pdf: {
            ...doc.pdf,
            pages: doc.pdf.pages.map((page) => ({
              ...page,
              view: [...page.view] as typeof page.view,
            })),
          },
        }
      : {}),
    ...(doc.pageBookmarks && doc.pageBookmarks.length > 0
      ? { pageBookmarks: doc.pageBookmarks.map((bookmark) => ({ ...bookmark })) }
      : {}),
  };
  return {
    version: SCHEMA_VERSION,
    view: doc.view,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
    regions: doc.regions.map((region) => ({
      id: region.id,
      kind: region.kind,
      strokes: region.strokes.map((stroke) => ({
        id: stroke.id,
        color: stroke.color,
        size: stroke.size,
        tool: stroke.tool,
        pts: quantizePts(stroke.pts),
        ...(stroke.style
          ? {
              style: {
                ...stroke.style,
                pressure: { ...stroke.style.pressure },
                freehand: { ...stroke.style.freehand },
              },
            }
          : {}),
      })),
    })),
  };
}

/** Serialize a document to its `v<n>:<base64>` payload string. */
export function encodeDocument(doc: InkDocument): string {
  const json = JSON.stringify(toStored(doc));
  return `v${SCHEMA_VERSION}:${deflateToBase64(json)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asTool(value: unknown): Tool {
  return value === "highlighter" ? "highlighter" : "pen";
}

function finiteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function normalizeStrokeStyle(raw: unknown): StrokeStyleSnapshotV1 | undefined {
  if (!isRecord(raw) || raw.version !== 1) return undefined;
  if (raw.tool !== "pen" && raw.tool !== "highlighter") return undefined;
  if (typeof raw.color !== "string" || !/^#[0-9a-f]{6}$/i.test(raw.color)) return undefined;
  if (!finiteIn(raw.size, 0.05, 128) || !finiteIn(raw.opacity, 0, 1)) return undefined;

  const pressureRaw = isRecord(raw.pressure) ? raw.pressure : null;
  const freehandRaw = isRecord(raw.freehand) ? raw.freehand : null;
  if (!pressureRaw || !freehandRaw) return undefined;
  if (typeof pressureRaw.enabled !== "boolean") return undefined;
  if (
    !finiteIn(pressureRaw.inputMin, 0, 1) ||
    !finiteIn(pressureRaw.inputMax, 0, 1) ||
    pressureRaw.inputMax <= pressureRaw.inputMin ||
    !finiteIn(pressureRaw.outputMin, 0, 1) ||
    !finiteIn(pressureRaw.outputMax, 0, 1) ||
    !finiteIn(pressureRaw.gamma, 0.1, 5) ||
    !finiteIn(pressureRaw.fallback, 0, 1)
  ) {
    return undefined;
  }
  const curve = pressureRaw.curve;
  if (!(curve === "linear" || curve === "soft" || curve === "medium" || curve === "hard")) {
    return undefined;
  }
  if (
    !finiteIn(freehandRaw.thinning, -1, 1) ||
    !finiteIn(freehandRaw.smoothing, 0, 1) ||
    !finiteIn(freehandRaw.streamline, 0, 1) ||
    !finiteIn(freehandRaw.startTaper, 0, 512) ||
    !finiteIn(freehandRaw.endTaper, 0, 512)
  ) {
    return undefined;
  }

  const pressure: PressureConfigV1 = {
    enabled: pressureRaw.enabled,
    inputMin: pressureRaw.inputMin,
    inputMax: pressureRaw.inputMax,
    outputMin: pressureRaw.outputMin,
    outputMax: pressureRaw.outputMax,
    curve,
    gamma: pressureRaw.gamma,
    fallback: pressureRaw.fallback,
  };
  const freehand: FreehandConfigV1 = {
    thinning: freehandRaw.thinning,
    smoothing: freehandRaw.smoothing,
    streamline: freehandRaw.streamline,
    startTaper: freehandRaw.startTaper,
    endTaper: freehandRaw.endTaper,
    ...(freehandRaw.geometryVersion === 1 || freehandRaw.geometryVersion === 2
      ? { geometryVersion: freehandRaw.geometryVersion }
      : {}),
  };
  return {
    version: 1,
    color: raw.color,
    size: raw.size,
    opacity: raw.opacity,
    tool: raw.tool,
    pressure,
    freehand,
  };
}

function normalizeView(raw: unknown, fallbackWidth: number): ViewState {
  const view = isRecord(raw) ? raw : {};
  const num = (v: unknown, d: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : d;
  const pageIndex =
    typeof view.pageIndex === "number" &&
    Number.isSafeInteger(view.pageIndex) &&
    view.pageIndex >= 0 &&
    view.pageIndex <= 1_000_000
      ? view.pageIndex
      : undefined;
  return {
    scrollY: num(view.scrollY, 0),
    width: normalizePaperWidth(view.width, fallbackWidth),
    scale: num(view.scale, 1),
    ...(pageIndex === undefined ? {} : { pageIndex }),
  };
}

function normalizePageBookmarks(raw: unknown): PageBookmarkV1[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const bookmarks: PageBookmarkV1[] = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    if (
      typeof value.id !== "string" ||
      value.id.length < 1 ||
      seen.has(value.id) ||
      typeof value.pageIndex !== "number" ||
      !Number.isInteger(value.pageIndex) ||
      value.pageIndex < 0 ||
      typeof value.name !== "string"
    )
      continue;
    seen.add(value.id);
    bookmarks.push({ id: value.id, pageIndex: value.pageIndex, name: value.name.slice(0, 120) });
  }
  return bookmarks.length > 0 ? bookmarks : undefined;
}

function normalizeStroke(raw: unknown, index: number): Stroke | null {
  if (!isRecord(raw)) return null;
  const pts = Array.isArray(raw.pts)
    ? raw.pts.filter((n): n is number => typeof n === "number")
    : [];
  // Drop a trailing partial point so length stays a multiple of the stride.
  const usable = pts.length - (pts.length % POINT_STRIDE);
  const style = normalizeStrokeStyle(raw.style);
  return {
    id: typeof raw.id === "string" ? raw.id : `s${index + 1}`,
    color: typeof raw.color === "string" ? raw.color : "#1a1a1a",
    size: typeof raw.size === "number" && raw.size > 0 ? raw.size : 3,
    tool: asTool(raw.tool),
    pts: dequantizePts(pts.slice(0, usable)),
    ...(style ? { style } : {}),
  };
}

/** Only vault-relative attachment paths are accepted from untrusted note data. */
export function isSafeImagePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) return false;
  if (/\\/.test(value)) return false;
  if (/^(?:\/|[a-z]:|[a-z][a-z0-9+.-]*:)/i.test(value)) return false;
  const parts = value.replace(/^\.\//, "").split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function normalizeCanvasImage(raw: unknown, index: number): CanvasImage | null {
  if (!isRecord(raw) || !isSafeImagePath(raw.path)) return null;
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  if (
    !finite(raw.x) ||
    !finite(raw.y) ||
    !finite(raw.width) ||
    !finite(raw.height) ||
    raw.width < 1 ||
    raw.height < 1 ||
    raw.width > 100_000 ||
    raw.height > 100_000
  ) {
    return null;
  }
  const originalWidth =
    finite(raw.originalWidth) && raw.originalWidth >= 1 ? raw.originalWidth : raw.width;
  const originalHeight =
    finite(raw.originalHeight) && raw.originalHeight >= 1 ? raw.originalHeight : raw.height;
  return {
    id: typeof raw.id === "string" && raw.id.length > 0 ? raw.id : "img-" + (index + 1),
    path: raw.path,
    alt: typeof raw.alt === "string" ? raw.alt.slice(0, 500) : "Canvas image",
    x: raw.x,
    y: raw.y,
    width: raw.width,
    height: raw.height,
    originalWidth,
    originalHeight,
  };
}

function normalizeLinkSticker(raw: unknown, index: number): LinkStickerV1 | null {
  if (!isRecord(raw) || !isRecord(raw.target)) return null;
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  if (
    !finite(raw.x) ||
    !finite(raw.y) ||
    !finite(raw.width) ||
    !finite(raw.height) ||
    raw.width < LINK_STICKER_MIN_WIDTH ||
    raw.height < LINK_STICKER_MIN_HEIGHT ||
    raw.width > 100_000 ||
    raw.height > 100_000 ||
    !isSafeImagePath(raw.target.path) ||
    !raw.target.path.toLowerCase().endsWith(".md")
  ) {
    return null;
  }
  const sourceObjectIds = Array.isArray(raw.sourceObjectIds)
    ? [
        ...new Set(
          raw.sourceObjectIds.filter(
            (value): value is string =>
              typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/i.test(value),
          ),
        ),
      ].slice(0, 512)
    : undefined;
  const subpath =
    typeof raw.target.subpath === "string" &&
    raw.target.subpath.startsWith("#") &&
    !/[\r\n]/.test(raw.target.subpath) &&
    raw.target.subpath.length <= 500
      ? raw.target.subpath
      : undefined;
  return {
    id:
      typeof raw.id === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/i.test(raw.id)
        ? raw.id
        : `lnk-${index + 1}`,
    target: {
      path: raw.target.path,
      label:
        typeof raw.target.label === "string" && raw.target.label.trim()
          ? raw.target.label.trim().slice(0, 160)
          : raw.target.path.replace(/\.md$/i, "").split("/").pop() || "Markdown note",
      ...(subpath ? { subpath } : {}),
    },
    x: raw.x,
    y: raw.y,
    width: raw.width,
    height: raw.height,
    ...(sourceObjectIds && sourceObjectIds.length > 0 ? { sourceObjectIds } : {}),
  };
}

function normalizeRegion(raw: unknown, index: number): Region {
  const region = isRecord(raw) ? raw : {};
  const strokesRaw = Array.isArray(region.strokes) ? region.strokes : [];
  const strokes: Stroke[] = [];
  strokesRaw.forEach((s, i) => {
    const stroke = normalizeStroke(s, i);
    if (stroke) strokes.push(stroke);
  });
  return {
    id: typeof region.id === "string" ? region.id : `r${index + 1}`,
    kind: "ink",
    strokes,
  };
}

/**
 * Apply forward migrations and normalize an untrusted parsed object into a valid
 * {@link InkDocument}. Future versions are rejected before this function runs.
 */
function migrate(raw: unknown, _version: number, fallbackWidth: number): InkDocument {
  if (!isRecord(raw)) throw new SerializeError("payload is not an object");
  const regionsRaw = Array.isArray(raw.regions) ? raw.regions : [];
  const regions = regionsRaw.map((r, i) => normalizeRegion(r, i));
  if (regions.length === 0) regions.push({ id: "r1", kind: "ink", strokes: [] });
  const meta = isRecord(raw.meta) ? raw.meta : {};
  const recognizedPageHashes: Record<string, string> = {};
  if (isRecord(meta.recognizedPageHashes)) {
    for (const [page, hash] of Object.entries(meta.recognizedPageHashes)) {
      if (/^[1-9]\d*$/.test(page) && typeof hash === "string" && hash) {
        recognizedPageHashes[page] = hash;
      }
    }
  }
  const paper = isRecord(meta.paper) ? normalizePageTemplateConfig(meta.paper) : undefined;
  const pdf = normalizePdfSource(meta.pdf);
  const pageBookmarks = normalizePageBookmarks(meta.pageBookmarks);
  const images: CanvasImage[] = [];
  if (Array.isArray(meta.images)) {
    meta.images.forEach((image, index) => {
      const normalized = normalizeCanvasImage(image, index);
      if (normalized) images.push(normalized);
    });
  }
  const linkStickers: LinkStickerV1[] = [];
  const stickerIds = new Set<string>();
  if (Array.isArray(meta.linkStickers)) {
    meta.linkStickers.forEach((sticker, index) => {
      const normalized = normalizeLinkSticker(sticker, index);
      if (!normalized || stickerIds.has(normalized.id)) return;
      stickerIds.add(normalized.id);
      linkStickers.push(normalized);
    });
  }
  return {
    version: SCHEMA_VERSION,
    view: normalizeView(raw.view, fallbackWidth),
    regions,
    images,
    linkStickers,
    ...(paper ? { paper } : {}),
    ...(pdf ? { pdf } : {}),
    ...(pageBookmarks ? { pageBookmarks } : {}),
    ...(typeof meta.recognizedHash === "string" ? { recognizedHash: meta.recognizedHash } : {}),
    ...(Object.keys(recognizedPageHashes).length > 0 ? { recognizedPageHashes } : {}),
  };
}

/** Rewrite sticker target paths inside a complete `.ink.md` file. */
export function rewriteInkFileLinkStickerTargets(
  markdown: string,
  oldPath: string,
  newPath: string,
  fallbackWidth = 1024,
): string {
  if (!markdown.includes("%%inkedmark")) return markdown;
  const parsed = parseInkFile(markdown, fallbackWidth);
  if (!parsed.doc) return markdown;
  if (rewriteLinkStickerTargetPaths(parsed.doc, oldPath, newPath) === 0) return markdown;
  return buildInkFile(parsed.body, parsed.doc);
}
/** Parse a `v<n>:<base64>` payload back into a document. */
export function decodeDocument(payload: string, fallbackWidth = 1024): InkDocument {
  const trimmed = payload.trim();
  const sep = trimmed.indexOf(":");
  if (trimmed[0] !== "v" || sep < 0) {
    throw new SerializeError("missing `v<n>:` version prefix");
  }
  const version = Number(trimmed.slice(1, sep));
  if (!Number.isInteger(version) || version < 1) throw new SerializeError("invalid version number");
  if (version > SCHEMA_VERSION) {
    throw new SerializeError(`unsupported future document version ${version}`);
  }

  let json: string;
  try {
    json = inflateFromBase64(trimmed.slice(sep + 1));
  } catch (cause) {
    throw new SerializeError("failed to inflate payload", cause);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new SerializeError("failed to parse payload JSON", cause);
  }

  return migrate(parsed, version, fallbackWidth);
}

// --- Full `.ink.md` file <-> (body, document) -------------------------------

const FRONTMATTER_RE = /^(\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/;

/** Split leading YAML frontmatter from the rest of the body (prose). */
export function splitFrontmatter(body: string): { frontmatter: string; prose: string } {
  const match = FRONTMATTER_RE.exec(body);
  if (match) return { frontmatter: match[1], prose: match[2] };
  return { frontmatter: "", prose: body };
}

export interface ParsedInkFile {
  /** Markdown body with the data block removed (the text layer + user prose). */
  body: string;
  /** Decoded document, or `null` if no valid block was present. */
  doc: InkDocument | null;
}

const OPEN = `%%${BLOCK_LABEL}`;

// Matches the `%%inkedmark … %%` block, with optional surrounding blank lines.
const BLOCK_RE = new RegExp(`\\n*[ \\t]*${OPEN}[ \\t]*\\n([\\s\\S]*?)\\n[ \\t]*%%[ \\t]*\\n?`);

/** Split a full `.ink.md` file into its markdown body and decoded document. */
const MANAGED_IMAGE_RE =
  /!\[([^\r\n]*)\]\((?:<([^>\r\n]+)>|([^\s)\r\n]+))\)[ \t]*\r?\n[ \t]*<!--\s*mathink:image\s+(\{[^\r\n]*\})\s*-->/g;

function unescapeAlt(value: string): string {
  const slash = String.fromCharCode(92);
  return value
    .split(slash + "]")
    .join("]")
    .split(slash + slash)
    .join(slash);
}

function escapeAlt(value: string): string {
  const slash = String.fromCharCode(92);
  return value
    .split(slash)
    .join(slash + slash)
    .split("]")
    .join(slash + "]");
}

/** Extract standard Markdown images that carry inklayer world-space metadata. */
export function parseManagedCanvasImages(body: string): CanvasImage[] {
  const images: CanvasImage[] = [];
  MANAGED_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MANAGED_IMAGE_RE.exec(body))) {
    try {
      const meta = JSON.parse(match[4]) as unknown;
      if (!isRecord(meta)) continue;
      const normalized = normalizeCanvasImage(
        {
          ...meta,
          path: match[2] ?? match[3],
          alt: unescapeAlt(match[1]),
        },
        images.length,
      );
      if (normalized && meta.version === 1) images.push(normalized);
    } catch {
      // Keep malformed Markdown untouched; it simply is not a canvas object.
    }
  }
  return images;
}

/** Remove only image pairs owned by inklayer, preserving ordinary Markdown images. */
export function stripManagedCanvasImages(body: string): string {
  MANAGED_IMAGE_RE.lastIndex = 0;
  return body
    .replace(MANAGED_IMAGE_RE, (whole, alt, angledPath, barePath, json) => {
      try {
        const meta = JSON.parse(json) as unknown;
        if (!isRecord(meta) || meta.version !== 1) return whole;
        const normalized = normalizeCanvasImage(
          {
            ...meta,
            path: angledPath ?? barePath,
            alt: unescapeAlt(alt),
          },
          0,
        );
        return normalized ? "" : whole;
      } catch {
        return whole;
      }
    })
    .replace(/\n{3,}/g, "\n\n");
}

/** Regenerate the AI-readable Markdown projection of all positioned images. */
export function syncManagedCanvasImages(body: string, images: readonly CanvasImage[]): string {
  const prose = stripManagedCanvasImages(body).replace(/\s+$/, "");
  if (images.length === 0) return prose;
  const blocks = images.map((image) => {
    const meta = JSON.stringify({
      version: 1,
      id: image.id,
      x: image.x,
      y: image.y,
      width: image.width,
      height: image.height,
      originalWidth: image.originalWidth,
      originalHeight: image.originalHeight,
    });
    const safePath = image.path.replace(/>/g, "%3E");
    return (
      "![" + escapeAlt(image.alt) + "](<" + safePath + ">)\n<!-- mathink:image " + meta + " -->"
    );
  });
  return prose + (prose ? "\n\n" : "") + blocks.join("\n\n");
}

export function parseInkFile(markdown: string, fallbackWidth = 1024): ParsedInkFile {
  const match = BLOCK_RE.exec(markdown);
  if (!match) return { body: markdown, doc: null };

  const body = markdown.slice(0, match.index) + markdown.slice(match.index + match[0].length);
  let doc: InkDocument | null = null;
  try {
    doc = decodeDocument(match[1], fallbackWidth);
  } catch {
    doc = null; // Degrade safely: keep the body, drop the unreadable block.
  }
  if (doc) {
    const projectedImages = parseManagedCanvasImages(body);
    if (projectedImages.length > 0) doc.images = projectedImages;
  }
  return { body, doc };
}

/** Re-emit a full `.ink.md` file: untouched body + regenerated data block. */
export function buildInkFile(body: string, doc: InkDocument): string {
  const payload = encodeDocument(doc);
  const trimmedBody = syncManagedCanvasImages(body, doc.images ?? []);
  const separator = trimmedBody.length > 0 ? "\n\n" : "";
  return `${trimmedBody}${separator}%%${BLOCK_LABEL}\n${payload}\n%%\n`;
}
