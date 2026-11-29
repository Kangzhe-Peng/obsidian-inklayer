/**
 * Pure document model. No DOM, no Obsidian imports.
 *
 * Points are stored flat as `[x, y, p, x, y, p, …]` to keep documents compact
 * and allocation-light; `p` is normalized pressure in `0..1` and coordinates
 * are world-space CSS px (floats). Quantization happens only at serialize time
 * (see `serialize.ts`).
 */

import { DEFAULT_PAPER_WIDTH, SCHEMA_VERSION } from "../constants";
import {
  DEFAULT_PAGE_TEMPLATE,
  DEFAULT_PAGE_TEMPLATE_SPACING,
  createPageTemplateConfig,
  type PageColor,
  type PageTemplate,
  type PageTemplateConfigV1,
  normalizePageTemplateConfig,
} from "./page-template";
import { normalizePaperWidth } from "./paper-layout";
import type { PdfSourceV1 } from "./pdf-document";
import { linkStickerBounds, type LinkStickerV1 } from "./link-sticker";
import type { StrokeStyleSnapshotV1, Tool } from "./stroke-style";

export type { Tool } from "./stroke-style";

export interface Stroke {
  id: string;
  color: string;
  size: number;
  tool: Tool;
  /** Immutable visual settings captured when the stroke was committed (schema v2+). */
  style?: StrokeStyleSnapshotV1;
  /** Flat tuples `[x, y, p, …]`; length is always a multiple of 3. */
  pts: number[];
}

/** A raster image positioned in world-space below the ink layer. */
export interface CanvasImage {
  id: string;
  /** Markdown-relative attachment path (never an absolute/device path). */
  path: string;
  alt: string;
  x: number;
  y: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

export interface PageBookmarkV1 {
  id: string;
  pageIndex: number;
  name: string;
}

export type RegionKind = "ink";

export interface Region {
  id: string;
  kind: RegionKind;
  strokes: Stroke[];
}

export interface ViewState {
  scrollY: number;
  width: number;
  scale: number;
  /** Last PDF page shown when this document was closed (zero-based). */
  pageIndex?: number;
}

export interface InkDocument {
  version: number;
  view: ViewState;
  regions: Region[];
  /** Positioned raster attachments, rendered below strokes. */
  images?: CanvasImage[];
  /** Movable bidirectional-link stickers rendered above ink without modifying a source PDF. */
  linkStickers?: LinkStickerV1[];
  /** World-space paper geometry persisted independently of app defaults. */
  paper?: PageTemplateConfigV1;
  /** Content hash of the strokes at the last successful recognition run. */
  recognizedHash?: string;
  /** Per-page hashes for successful current-page recognition runs (one-based keys). */
  recognizedPageHashes?: Record<string, string>;
  /** Optional immutable PDF source rendered below the shared ink canvas. */
  pdf?: PdfSourceV1;
  /** User-named page shortcuts shown in the shared document drawer. */
  pageBookmarks?: PageBookmarkV1[];
}

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Number of coordinate components per point (`x`, `y`, `p`). */
export const POINT_STRIDE = 3;

/** Create an empty single-region document. */
export function emptyDocument(width: number = DEFAULT_PAPER_WIDTH): InkDocument {
  return {
    version: SCHEMA_VERSION,
    view: { scrollY: 0, width: normalizePaperWidth(width), scale: 1 },
    regions: [{ id: "r1", kind: "ink", strokes: [] }],
    images: [],
    linkStickers: [],
  };
}

/**
 * Add paper metadata to legacy documents without changing their stroke data.
 * Existing ruled/grid documents are locked immediately; empty documents stay
 * editable until the first canvas object is committed.
 */
export function ensureDocumentPaper(
  doc: InkDocument,
  template: PageTemplate = DEFAULT_PAGE_TEMPLATE,
  spacing = DEFAULT_PAGE_TEMPLATE_SPACING,
  color: PageColor = "theme",
): PageTemplateConfigV1 {
  if (!doc.paper) {
    doc.paper = createPageTemplateConfig(
      template,
      spacing,
      template !== "plain" && hasCanvasObjects(doc),
      color,
    );
    // The pre-lock ruled CSS drew its 1 px line at the end of each tile while
    // grid drew at the start. Preserve that exact legacy phase on migration;
    // new documents use the unified zero-origin geometry.
    if (template === "ruled" && hasCanvasObjects(doc)) {
      doc.paper.originY = -1;
    }
  } else {
    doc.paper = normalizePageTemplateConfig(
      doc.paper,
      createPageTemplateConfig(template, spacing, false, color),
    );
  }
  return doc.paper;
}

/** The primary ink region, creating one if the document somehow has none. */
export function primaryRegion(doc: InkDocument): Region {
  let region = doc.regions[0];
  if (!region) {
    region = { id: "r1", kind: "ink", strokes: [] };
    doc.regions.push(region);
  }
  return region;
}

/** Total stroke count across all regions. */
export function strokeCount(doc: InkDocument): number {
  let n = 0;
  for (const region of doc.regions) n += region.strokes.length;
  return n;
}

/** True when the canvas owns any persisted drawable or positioned object. */
export function hasCanvasObjects(doc: InkDocument): boolean {
  return (
    strokeCount(doc) > 0 ||
    (doc.images ?? []).length > 0 ||
    (doc.linkStickers ?? []).length > 0
  );
}

/** Axis-aligned bounds of a stroke's points, or `null` if it has none. */
export function strokeBounds(stroke: Stroke): Bounds | null {
  const { pts } = stroke;
  if (pts.length < POINT_STRIDE) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += POINT_STRIDE) {
    const x = pts[i];
    const y = pts[i + 1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

/** Axis-aligned world-space bounds of a positioned image. */
export function imageBounds(image: CanvasImage): Bounds {
  return {
    minX: image.x,
    minY: image.y,
    maxX: image.x + image.width,
    maxY: image.y + image.height,
  };
}

/**
 * FNV-1a content hash of every stroke (ids + quantized points). Used to skip
 * recognition when the ink hasn't changed since the last run — recognizing the
 * same page twice wastes an API call and can churn previously-good text.
 */
export function strokeListContentHash(strokes: readonly Stroke[]): string {
  let h = 0x811c9dc5;
  const mix = (n: number): void => {
    h ^= n | 0;
    h = Math.imul(h, 0x01000193);
  };
  for (const stroke of strokes) {
    for (let i = 0; i < stroke.id.length; i++) mix(stroke.id.charCodeAt(i));
    mix(stroke.pts.length);
    for (const v of stroke.pts) mix(Math.round(v * 100));
  }
  return (h >>> 0).toString(36);
}

export function strokesContentHash(doc: InkDocument): string {
  return strokeListContentHash(doc.regions.flatMap((region) => region.strokes));
}

/** Union of every stroke's bounds in a document, or `null` if empty. */
export function documentBounds(doc: InkDocument): Bounds | null {
  let acc: Bounds | null = null;
  for (const region of doc.regions) {
    for (const stroke of region.strokes) {
      const b = strokeBounds(stroke);
      if (!b) continue;
      acc = acc
        ? {
            minX: Math.min(acc.minX, b.minX),
            minY: Math.min(acc.minY, b.minY),
            maxX: Math.max(acc.maxX, b.maxX),
            maxY: Math.max(acc.maxY, b.maxY),
          }
        : b;
    }
  }
  for (const image of doc.images ?? []) {
    const b = imageBounds(image);
    acc = acc
      ? {
          minX: Math.min(acc.minX, b.minX),
          minY: Math.min(acc.minY, b.minY),
          maxX: Math.max(acc.maxX, b.maxX),
          maxY: Math.max(acc.maxY, b.maxY),
        }
      : b;
  }
  for (const sticker of doc.linkStickers ?? []) {
    const b = linkStickerBounds(sticker);
    acc = acc
      ? {
          minX: Math.min(acc.minX, b.minX),
          minY: Math.min(acc.minY, b.minY),
          maxX: Math.max(acc.maxX, b.maxX),
          maxY: Math.max(acc.maxY, b.maxY),
        }
      : b;
  }
  return acc;
}
