/**
 * Wet/dry canvas renderer (DOM).
 *
 * Two viewport-sized canvases share a transform that maps world coords to
 * device pixels: device = (world - scrollY) * scale * dpr. Keeping the canvases
 * the size of the visible viewport (not the whole paper roll) avoids iOS WebKit
 * max-canvas-dimension limits and keeps fills cheap.
 *
 * - dry: committed strokes, repainted on demand (scroll / commit), viewport-culled.
 * - wet: the in-progress stroke, drawn synchronously per input sample for the
 *   lowest perceptible latency.
 */

import { DEFAULT_HIGHLIGHTER_ALPHA, DEFAULT_PAPER_HEIGHT } from "../constants";
import { resolveStrokeColor } from "./ink-color";
import {
  type FreehandOptions,
  optionsForStrokeStyle,
  outlineToSvgPath,
  strokeOutline,
} from "../ink/freehand";
import { type Bounds, type InkDocument, type Stroke, strokeBounds } from "../model/document";
import type { ViewportState } from "./viewport";
import { type StrokeStyleSnapshotV1, legacyStrokeStyle } from "../model/stroke-style";

export type StrokeStyle = StrokeStyleSnapshotV1;

export const WET_INK_TAIL_POINTS = 64;
export const WET_INK_BAKE_CHUNK_POINTS = 32;
export const WET_INK_OVERLAP_POINTS = 10;
export const MIN_CACHEABLE_WET_SCREEN_WIDTH = 1.25;

export interface WetInkWindowPlan {
  bakeFrom: number;
  bakeTo: number;
  tailFrom: number;
}

interface AggregatedPageRun {
  kind: "aggregate";
  key: string;
  path: Path2D;
  style: StrokeStyle;
}

interface IndividualPageRun {
  kind: "individual";
  stroke: Stroke;
  style: StrokeStyle;
}

type PageRun = AggregatedPageRun | IndividualPageRun;

interface PagePathCacheEntry {
  usePressure: boolean;
  highlighterAlpha: number;
  runs: PageRun[];
}

interface DevicePixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Pure planning for the rasterized stable head + live vector tail. */
export function planWetInkWindow(
  committedPointCount: number,
  cachedPointCount: number,
): WetInkWindowPlan {
  const stableTarget = Math.max(0, committedPointCount - WET_INK_TAIL_POINTS);
  const bakeTo =
    stableTarget - cachedPointCount >= WET_INK_BAKE_CHUNK_POINTS ? stableTarget : cachedPointCount;
  return {
    bakeFrom: Math.max(0, cachedPointCount - WET_INK_OVERLAP_POINTS),
    bakeTo,
    tailFrom: Math.max(0, bakeTo - WET_INK_OVERLAP_POINTS),
  };
}

/** Blended or currently/reference-thin strokes use the exact full path. */
export function canCacheWetInk(
  style: StrokeStyle,
  screenWidth = style.size,
  referenceScreenWidth = screenWidth,
): boolean {
  return (
    style.tool === "pen" &&
    style.opacity >= 0.99 &&
    screenWidth >= MIN_CACHEABLE_WET_SCREEN_WIDTH &&
    referenceScreenWidth >= MIN_CACHEABLE_WET_SCREEN_WIDTH &&
    style.freehand.startTaper === 0 &&
    style.freehand.endTaper === 0
  );
}

/**
 * Subpixel opaque ink must not be repeatedly cleared on a desynchronized
 * Android canvas. A pen that is thin at fit-to-width stays synchronized even
 * when zoom makes its current screen width large; otherwise zoom itself would
 * cross the route threshold and re-enable the faulty head/tail compositor.
 */
export function needsSynchronizedThinWetInk(
  style: StrokeStyle,
  screenWidth = style.size,
  referenceScreenWidth = screenWidth,
): boolean {
  return (
    style.tool === "pen" &&
    style.opacity >= 0.99 &&
    Math.min(screenWidth, referenceScreenWidth) < MIN_CACHEABLE_WET_SCREEN_WIDTH
  );
}

function get2dContext(
  canvas: HTMLCanvasElement,
  desynchronized: boolean,
): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d", { desynchronized });
  if (!ctx) throw new Error("inklayer: 2D canvas context unavailable");
  return ctx;
}

export class Renderer {
  /** Highlighter opacity (0..1); overridable from settings. */
  highlighterAlpha = DEFAULT_HIGHLIGHTER_ALPHA;
  /** Paper theme; monochrome ink adapts to it (see canvas/ink-color.ts). */
  darkTheme = false;
  private readonly dryCtx: CanvasRenderingContext2D;
  private readonly wetHeadCtx: CanvasRenderingContext2D;
  private readonly wetCtx: CanvasRenderingContext2D;
  private dpr = 1;
  private cssWidth = 0;
  private cssHeight = 0;
  private offsetX = 0;
  private viewport: ViewportState = { scrollY: 0, scale: 1, width: 0 };
  private wetCachedPointCount = 0;
  private wetCommitFrame = 0;
  /** A thin live stroke has touched the reusable wet backing stores. */
  private thinWetBackingDirty = false;
  /** Previous live-tail pixels; the next frame clears only this small region. */
  private wetTailDirty: DevicePixelRect | null = null;
  /** Committed world-space geometry survives scroll/zoom; only the transform changes. */
  private strokePathCache = new WeakMap<Stroke, { signature: string; path: Path2D }>();
  /** Fixed-page vector batches avoid hundreds of per-stroke draws on every scroll frame. */
  private readonly pagePathCache = new Map<number, PagePathCacheEntry>();

  constructor(
    private readonly dry: HTMLCanvasElement,
    private readonly wetHead: HTMLCanvasElement,
    private readonly wet: HTMLCanvasElement,
    desynchronized: boolean,
  ) {
    // The dry layer holds committed strokes, so it must retain its buffer: a
    // desynchronized 2D context can drop content when drawing stops on iOS
    // WebKit, making committed ink vanish (sometimes leaving torn fragments).
    // Only the wet layer — repainted every input sample — takes the low-latency
    // desynchronized path.
    this.dryCtx = get2dContext(dry, false);
    // The stable-head canvas doubles as the exact live layer for subpixel
    // opaque ink. Keep it synchronized so Android WebView cannot retain torn
    // antialiased fragments between full-path replacements. Normal-width live
    // tails remain on the desynchronized canvas below for minimum latency.
    this.wetHeadCtx = get2dContext(wetHead, false);
    this.wetCtx = get2dContext(wet, desynchronized);
    // The wet layer sits above the dry layer, so it may only be visible while a
    // stroke is in progress. A desynchronized canvas can fail to clear to
    // transparent on iOS WebKit; hiding it when idle guarantees it never masks
    // committed ink on the dry layer below.
    this.wetHead.classList.add("inkedmark-wet-hidden");
    this.wet.classList.add("inkedmark-wet-hidden");
  }

  /** Resize both backing stores to the visible viewport at the given DPR. */
  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.dpr = dpr;
    for (const canvas of [this.dry, this.wetHead, this.wet]) {
      canvas.width = Math.max(1, Math.round(cssWidth * dpr));
      canvas.height = Math.max(1, Math.round(cssHeight * dpr));
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${cssHeight}px`;
    }
    this.wetCachedPointCount = 0;
    this.wetTailDirty = null;
    this.thinWetBackingDirty = false;
  }

  /**
   * @param viewport scroll/scale/width state
   * @param offsetX paper's left edge within the canvas, in CSS px (centering)
   */
  setViewport(viewport: ViewportState, offsetX = 0): void {
    this.viewport = viewport;
    this.offsetX = offsetX;
  }

  private applyTransform(ctx: CanvasRenderingContext2D): void {
    const k = this.dpr * this.viewport.scale;
    ctx.setTransform(k, 0, 0, k, this.offsetX * this.dpr, -this.viewport.scrollY * k);
  }

  private clear(ctx: CanvasRenderingContext2D): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.dpr * this.cssWidth, this.dpr * this.cssHeight);
  }

  /**
   * Reassigning canvas width is the spec-defined hard reset for its bitmap and
   * drawing state. This is stronger than clearRect on Android WebView, where a
   * hidden/re-shown desynchronized surface can otherwise resurrect old
   * antialiased pixels during the next stroke.
   */
  private resetWetBackingStores(): void {
    const headWidth = this.wetHead.width;
    const tailWidth = this.wet.width;
    this.wetHead.width = headWidth;
    this.wet.width = tailWidth;
    this.wetCachedPointCount = 0;
    this.wetTailDirty = null;
    this.thinWetBackingDirty = false;
  }

  private wetTailRect(pts: readonly number[], style: StrokeStyle): DevicePixelRect | null {
    if (pts.length < 3) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let index = 0; index + 2 < pts.length; index += 3) {
      const x = this.offsetX + pts[index] * this.viewport.scale;
      const y = (pts[index + 1] - this.viewport.scrollY) * this.viewport.scale;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    // perfect-freehand's pressure width and antialiasing can extend beyond the
    // sample hull. A full base-size pad plus 4 CSS px is deliberately generous.
    const pad = Math.max(4, style.size * this.viewport.scale + 2);
    const canvasWidth = this.dpr * this.cssWidth;
    const canvasHeight = this.dpr * this.cssHeight;
    const left = Math.max(0, Math.floor((minX - pad) * this.dpr));
    const top = Math.max(0, Math.floor((minY - pad) * this.dpr));
    const right = Math.min(canvasWidth, Math.ceil((maxX + pad) * this.dpr));
    const bottom = Math.min(canvasHeight, Math.ceil((maxY + pad) * this.dpr));
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  private clearWetTail(): void {
    if (!this.wetTailDirty) return;
    this.wetCtx.setTransform(1, 0, 0, 1, 0, 0);
    const { x, y, width, height } = this.wetTailDirty;
    this.wetCtx.clearRect(x, y, width, height);
    this.wetTailDirty = null;
  }

  private replaceWetTail(pts: number[], style: StrokeStyle, reliableFullClear = false): void {
    if (reliableFullClear) {
      // Android desynchronized canvases can retain the antialiased edge of a
      // partially-cleared tap. Thin ink uses a full transparent replacement;
      // opaque normal-width tails keep the faster dirty-rectangle path.
      this.clear(this.wetCtx);
      this.wetTailDirty = null;
    } else {
      this.clearWetTail();
    }
    this.applyTransform(this.wetCtx);
    this.fillStroke(this.wetCtx, pts, style, false);
    this.wetTailDirty = this.wetTailRect(pts, style);
  }

  private optionsFor(style: StrokeStyle): FreehandOptions {
    return optionsForStrokeStyle(style);
  }

  private fillStroke(
    ctx: CanvasRenderingContext2D,
    pts: number[],
    style: StrokeStyle,
    complete: boolean,
  ): void {
    if (pts.length < 3) return;
    const outline = strokeOutline(pts, this.optionsFor(style), complete);
    const path = outlineToSvgPath(outline);
    if (!path) return;

    ctx.save();
    ctx.globalAlpha = style.opacity;
    if (style.tool === "highlighter") {
      ctx.globalCompositeOperation = "multiply";
    }
    ctx.fillStyle = resolveStrokeColor(style.color, style.tool, this.darkTheme);
    ctx.fill(new Path2D(path));
    ctx.restore();
  }

  /** Invalidate after any committed stroke geometry/style mutation or undo/redo. */
  invalidateStrokeCache(): void {
    this.strokePathCache = new WeakMap();
    this.pagePathCache.clear();
  }

  /** Invalidate page batches after removals without discarding reusable stroke geometry. */
  invalidatePageCache(): void {
    this.pagePathCache.clear();
  }

  private committedPath(stroke: Stroke, style: StrokeStyle): Path2D | null {
    const signature = [
      stroke.pts.length,
      style.size,
      style.pressure.enabled ? 1 : 0,
      style.freehand.thinning,
      style.freehand.smoothing,
      style.freehand.streamline,
      style.freehand.startTaper,
      style.freehand.endTaper,
      style.freehand.geometryVersion ?? 1,
    ].join(":");
    const cached = this.strokePathCache.get(stroke);
    if (cached?.signature === signature) return cached.path;
    const outline = strokeOutline(stroke.pts, this.optionsFor(style), true);
    const pathData = outlineToSvgPath(outline);
    if (!pathData) return null;
    const path = new Path2D(pathData);
    this.strokePathCache.set(stroke, { signature, path });
    return path;
  }

  private fillCommittedStroke(
    ctx: CanvasRenderingContext2D,
    stroke: Stroke,
    style: StrokeStyle,
  ): void {
    const path = this.committedPath(stroke, style);
    if (!path) return;
    ctx.save();
    ctx.globalAlpha = style.opacity;
    if (style.tool === "highlighter") ctx.globalCompositeOperation = "multiply";
    ctx.fillStyle = resolveStrokeColor(style.color, style.tool, this.darkTheme);
    ctx.fill(path);
    ctx.restore();
  }

  private fillCommittedPath(ctx: CanvasRenderingContext2D, path: Path2D, style: StrokeStyle): void {
    ctx.save();
    ctx.globalAlpha = style.opacity;
    if (style.tool === "highlighter") ctx.globalCompositeOperation = "multiply";
    ctx.fillStyle = resolveStrokeColor(style.color, style.tool, this.darkTheme);
    ctx.fill(path);
    ctx.restore();
  }

  private aggregateKey(style: StrokeStyle): string | null {
    if (style.tool !== "pen" || style.opacity < 0.99) return null;
    return `${style.color}:${style.opacity}`;
  }

  private appendPageRun(runs: PageRun[], stroke: Stroke, style: StrokeStyle, path: Path2D): void {
    const key = this.aggregateKey(style);
    const previous = runs[runs.length - 1];
    if (key && previous?.kind === "aggregate" && previous.key === key) {
      previous.path.addPath(path);
      return;
    }
    if (key) {
      const aggregate = new Path2D();
      aggregate.addPath(path);
      runs.push({ kind: "aggregate", key, path: aggregate, style });
    } else {
      // Blended strokes stay individual so overlaps retain their darkness.
      runs.push({ kind: "individual", stroke, style });
    }
  }

  private strokePageRange(stroke: Stroke, style: StrokeStyle): [number, number] | null {
    const bounds = strokeBounds(stroke);
    if (!bounds) return null;
    const radius = Math.max(0, style.size / 2);
    return [
      Math.max(0, Math.floor((bounds.minY - radius) / DEFAULT_PAPER_HEIGHT)),
      Math.max(0, Math.floor((bounds.maxY + radius) / DEFAULT_PAPER_HEIGHT)),
    ];
  }

  private buildPageCache(doc: InkDocument, page: number, usePressure: boolean): PagePathCacheEntry {
    const runs: PageRun[] = [];
    for (const region of doc.regions) {
      for (const stroke of region.strokes) {
        const style = styleOf(stroke, usePressure, this.highlighterAlpha);
        const range = this.strokePageRange(stroke, style);
        if (!range || page < range[0] || page > range[1]) continue;
        const path = this.committedPath(stroke, style);
        if (path) this.appendPageRun(runs, stroke, style, path);
      }
    }
    const entry = { usePressure, highlighterAlpha: this.highlighterAlpha, runs };
    this.pagePathCache.set(page, entry);
    return entry;
  }

  private pageCache(doc: InkDocument, page: number, usePressure: boolean): PagePathCacheEntry {
    const cached = this.pagePathCache.get(page);
    if (
      cached &&
      cached.usePressure === usePressure &&
      cached.highlighterAlpha === this.highlighterAlpha
    ) {
      return cached;
    }
    return this.buildPageCache(doc, page, usePressure);
  }

  private drawPageCache(ctx: CanvasRenderingContext2D, entry: PagePathCacheEntry): void {
    for (const run of entry.runs) {
      if (run.kind === "aggregate") this.fillCommittedPath(ctx, run.path, run.style);
      else this.fillCommittedStroke(ctx, run.stroke, run.style);
    }
  }

  /**
   * Repaint the dry layer from committed strokes, culling off-screen ones.
   * `hidden` strokes are skipped (used for live erase preview).
   */
  renderDocument(
    doc: InkDocument,
    usePressure: boolean,
    hidden?: ReadonlySet<string>,
    selectionBounds?: Bounds | null,
  ): void {
    this.clear(this.dryCtx);
    this.applyTransform(this.dryCtx);

    const top = this.viewport.scrollY;
    const bottom = top + this.cssHeight / this.viewport.scale;

    // Normal scrolling uses fixed-page vector batches. Erase/move previews need
    // per-stroke hiding, so those uncommon paths retain exact individual draws.
    if (!hidden || hidden.size === 0) {
      const firstPage = Math.max(0, Math.floor(top / DEFAULT_PAPER_HEIGHT));
      const lastPage = Math.max(firstPage, Math.floor(bottom / DEFAULT_PAPER_HEIGHT));
      for (let page = firstPage; page <= lastPage; page++) {
        const pageTop = page * DEFAULT_PAPER_HEIGHT;
        this.dryCtx.save();
        this.dryCtx.beginPath();
        this.dryCtx.rect(0, pageTop, this.viewport.width, DEFAULT_PAPER_HEIGHT);
        this.dryCtx.clip();
        this.drawPageCache(this.dryCtx, this.pageCache(doc, page, usePressure));
        this.dryCtx.restore();
      }
      if (selectionBounds) this.strokeRect(this.dryCtx, selectionBounds, 8);
      return;
    }

    for (const region of doc.regions) {
      for (const stroke of region.strokes) {
        if (hidden?.has(stroke.id)) continue;
        const bounds = strokeBounds(stroke);
        if (bounds && (bounds.maxY < top || bounds.minY > bottom)) continue;
        this.fillCommittedStroke(
          this.dryCtx,
          stroke,
          styleOf(stroke, usePressure, this.highlighterAlpha),
        );
      }
    }

    if (selectionBounds) this.strokeRect(this.dryCtx, selectionBounds, 8);
  }

  /** Draw a dashed selection/marquee rectangle in world coords. */
  private strokeRect(ctx: CanvasRenderingContext2D, b: Bounds, pad: number): void {
    const scale = this.viewport.scale || 1;
    ctx.save();
    ctx.lineWidth = 1.5 / scale;
    ctx.setLineDash([6 / scale, 4 / scale]);
    ctx.strokeStyle = "rgba(120,170,255,0.95)";
    ctx.strokeRect(
      b.minX - pad,
      b.minY - pad,
      b.maxX - b.minX + 2 * pad,
      b.maxY - b.minY + 2 * pad,
    );
    ctx.restore();
  }

  /** Draw the in-progress marquee rectangle on the wet layer. */
  renderMarquee(bounds: Bounds): void {
    this.clear(this.wetHeadCtx);
    this.wetHead.classList.add("inkedmark-wet-hidden");
    this.wetCachedPointCount = 0;
    this.clear(this.wetCtx);
    this.applyTransform(this.wetCtx);
    this.wetCtx.save();
    this.wetCtx.fillStyle = "rgba(120,170,255,0.12)";
    this.wetCtx.fillRect(
      bounds.minX,
      bounds.minY,
      bounds.maxX - bounds.minX,
      bounds.maxY - bounds.minY,
    );
    this.wetCtx.restore();
    this.strokeRect(this.wetCtx, bounds, 0);
    this.wet.classList.remove("inkedmark-wet-hidden");
  }

  /** Draw an in-progress arbitrary closed lasso on the wet overlay. */
  renderLasso(points: readonly { x: number; y: number }[]): void {
    this.clear(this.wetHeadCtx);
    this.wetHead.classList.add("inkedmark-wet-hidden");
    this.wetCachedPointCount = 0;
    this.clear(this.wetCtx);
    if (points.length < 2) {
      this.wet.classList.add("inkedmark-wet-hidden");
      return;
    }
    this.applyTransform(this.wetCtx);
    const scale = this.viewport.scale || 1;
    this.wetCtx.save();
    this.wetCtx.beginPath();
    this.wetCtx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) this.wetCtx.lineTo(points[i].x, points[i].y);
    if (points.length >= 3) {
      this.wetCtx.closePath();
      this.wetCtx.fillStyle = "rgba(120,170,255,0.12)";
      this.wetCtx.fill();
    }
    this.wetCtx.lineWidth = 1.5 / scale;
    this.wetCtx.setLineDash([6 / scale, 4 / scale]);
    this.wetCtx.strokeStyle = "rgba(120,170,255,0.95)";
    this.wetCtx.stroke();
    this.wetCtx.restore();
    this.wet.classList.remove("inkedmark-wet-hidden");
  }

  /**
   * Preview a selection move without mutating stroke samples or invalidating
   * committed paths. The dry layer is rendered once with these strokes hidden;
   * subsequent frames only translate their cached paths on the wet overlay.
   */
  renderSelectionPreview(
    strokes: readonly Stroke[],
    usePressure: boolean,
    bounds: Bounds,
    dx: number,
    dy: number,
  ): void {
    this.clear(this.wetHeadCtx);
    this.wetHead.classList.add("inkedmark-wet-hidden");
    this.wetCachedPointCount = 0;
    this.clear(this.wetCtx);
    this.applyTransform(this.wetCtx);
    this.wetCtx.save();
    this.wetCtx.translate(dx, dy);
    for (const stroke of strokes) {
      this.fillCommittedStroke(
        this.wetCtx,
        stroke,
        styleOf(stroke, usePressure, this.highlighterAlpha),
      );
    }
    this.strokeRect(this.wetCtx, bounds, 8);
    this.wetCtx.restore();
    this.wet.classList.remove("inkedmark-wet-hidden");
  }

  /**
   * Draw a single newly-committed stroke onto the dry layer WITHOUT clearing it.
   * This keeps commit O(1) instead of re-outlining every stroke on each pen-up —
   * the O(n) full repaint was starving the main thread (and dropping incoming
   * pointer events) as a note filled up. Full repaints happen only on
   * scroll/resize/undo via {@link renderDocument}.
   */
  appendCommittedStroke(stroke: Stroke, usePressure: boolean): void {
    this.applyTransform(this.dryCtx);
    const style = styleOf(stroke, usePressure, this.highlighterAlpha);
    const path = this.committedPath(stroke, style);
    if (!path) return;
    this.fillCommittedPath(this.dryCtx, path, style);

    const range = this.strokePageRange(stroke, style);
    if (!range) return;
    for (let page = range[0]; page <= range[1]; page++) {
      const cached = this.pagePathCache.get(page);
      if (
        cached &&
        cached.usePressure === usePressure &&
        cached.highlighterAlpha === this.highlighterAlpha
      ) {
        this.appendPageRun(cached.runs, stroke, style, path);
      }
    }
  }

  /**
   * Hand an in-progress stroke from the wet canvases to the persistent dry
   * canvas without exposing an empty compositor frame. The replacement must be
   * painted underneath before either wet layer is cleared/hidden.
   */
  commitWetStroke(stroke: Stroke, usePressure: boolean, referenceScreenWidth?: number): void {
    const style = styleOf(stroke, usePressure, this.highlighterAlpha);
    const screenWidth = style.size * this.viewport.scale;
    const referenceWidth = referenceScreenWidth ?? screenWidth;
    const thinSynchronized = needsSynchronizedThinWetInk(style, screenWidth, referenceWidth);
    if (thinSynchronized) {
      // Replace the in-progress (last=false) geometry with the exact committed
      // Path2D before handing it to dry ink. The two visible layers are then
      // pixel-identical during the one-frame compositor handoff.
      this.clear(this.wetHeadCtx);
      this.clear(this.wetCtx);
      this.wetTailDirty = null;
      const path = this.committedPath(stroke, style);
      if (path) {
        this.applyTransform(this.wetHeadCtx);
        this.fillCommittedPath(this.wetHeadCtx, path, style);
        this.wetHead.classList.remove("inkedmark-wet-hidden");
      }
      this.thinWetBackingDirty = true;
      this.wet.classList.add("inkedmark-wet-hidden");
    }
    this.appendCommittedStroke(stroke, usePressure);
    if (this.wetCommitFrame) window.cancelAnimationFrame(this.wetCommitFrame);
    const hideWet = (): void => {
      this.wetHead.classList.add("inkedmark-wet-hidden");
      this.wet.classList.add("inkedmark-wet-hidden");
    };
    if (thinSynchronized) {
      // A requestAnimationFrame callback runs before its frame is painted. One
      // callback therefore was not a visible handoff at all: it hid wet ink in
      // the same frame in which dry ink was first eligible for compositing.
      // Keep the identical opaque wet path through one actual rendered frame,
      // then hide it and discard the backing stores so the next pointerdown
      // cannot resurrect pixels from any earlier thin stroke.
      this.wetCommitFrame = window.requestAnimationFrame(() => {
        this.wetCommitFrame = window.requestAnimationFrame(() => {
          this.wetCommitFrame = 0;
          hideWet();
          this.resetWetBackingStores();
        });
      });
      return;
    }
    // Normal-width and blended tools retain the established single-callback
    // handoff. In particular, a highlighter must not remain over its committed
    // copy for an extra rendered frame because the overlap would darken it.
    this.wetCommitFrame = window.requestAnimationFrame(() => {
      this.wetCommitFrame = 0;
      hideWet();
    });
  }

  /** Prepare a new stroke without clearing the full tail canvas twice. */
  beginWetStroke(): void {
    if (this.wetCommitFrame) {
      window.cancelAnimationFrame(this.wetCommitFrame);
      this.wetCommitFrame = 0;
    }
    // Rapid writing can begin before the second handoff frame above. Resetting
    // here is the fallback that still guarantees a fresh bitmap; the ordinary
    // case already reset after commit and stays off this pointerdown hot path.
    if (this.thinWetBackingDirty) this.resetWetBackingStores();
    else {
      if (this.wetCachedPointCount > 0) this.clear(this.wetHeadCtx);
      this.wetCachedPointCount = 0;
    }
    this.wetHead.classList.add("inkedmark-wet-hidden");
    // renderWet clears and replaces the tail before making it visible.
    this.wet.classList.add("inkedmark-wet-hidden");
  }

  /**
   * Draw the in-progress stroke. Opaque pen heads are incrementally baked to a
   * second wet canvas; every frame only rebuilds a bounded live tail. Blended
   * tools retain the exact full-stroke path because overlapping cache chunks
   * would darken them.
   */
  renderWet(
    pts: number[],
    style: StrokeStyle,
    committedPointCount: number,
    referenceScreenWidth?: number,
  ): void {
    // Chunked perfect-freehand heads use overlapping capped subpaths. At
    // subpixel widths those caps become visible as detached dots/dashes, so a
    // thin stroke uses the exact full outline until commit.
    const screenWidth = style.size * this.viewport.scale;
    const referenceWidth = referenceScreenWidth ?? screenWidth;
    if (needsSynchronizedThinWetInk(style, screenWidth, referenceWidth)) {
      // Exact full-path replacement on the synchronized layer. This is the
      // only reliable way to prevent the vivo/Android desynchronized canvas
      // from retaining the edge of a subpixel tap after the centre changes.
      this.clear(this.wetHeadCtx);
      this.applyTransform(this.wetHeadCtx);
      this.fillStroke(this.wetHeadCtx, pts, style, false);
      this.wetCachedPointCount = committedPointCount;
      this.thinWetBackingDirty = true;
      this.wetHead.classList.remove("inkedmark-wet-hidden");
      this.wet.classList.add("inkedmark-wet-hidden");
      return;
    }
    const cacheable = canCacheWetInk(style, screenWidth, referenceWidth);
    if (!cacheable) {
      if (this.wetCachedPointCount > 0) this.clear(this.wetHeadCtx);
      this.wetHead.classList.add("inkedmark-wet-hidden");
      this.wetCachedPointCount = 0;
      this.replaceWetTail(
        pts,
        style,
        Math.min(screenWidth, referenceWidth) < MIN_CACHEABLE_WET_SCREEN_WIDTH,
      );
      this.wet.classList.remove("inkedmark-wet-hidden");
      return;
    }

    const plan = planWetInkWindow(committedPointCount, this.wetCachedPointCount);
    if (plan.bakeTo > this.wetCachedPointCount) {
      this.applyTransform(this.wetHeadCtx);
      this.fillStroke(this.wetHeadCtx, pts.slice(plan.bakeFrom * 3, plan.bakeTo * 3), style, false);
      this.wetCachedPointCount = plan.bakeTo;
      this.wetHead.classList.remove("inkedmark-wet-hidden");
    }
    this.replaceWetTail(pts.slice(plan.tailFrom * 3), style);
    this.wet.classList.remove("inkedmark-wet-hidden");
  }

  /** Clear the wet layer and hide it so it cannot mask the dry layer. */
  clearWet(): void {
    if (this.wetCommitFrame) {
      window.cancelAnimationFrame(this.wetCommitFrame);
      this.wetCommitFrame = 0;
    }
    if (this.thinWetBackingDirty) this.resetWetBackingStores();
    else {
      this.clear(this.wetHeadCtx);
      this.clear(this.wetCtx);
      this.wetTailDirty = null;
      this.wetCachedPointCount = 0;
    }
    this.wetHead.classList.add("inkedmark-wet-hidden");
    this.wet.classList.add("inkedmark-wet-hidden");
  }
}

export function styleOf(
  stroke: Stroke,
  usePressure: boolean,
  highlighterAlpha = DEFAULT_HIGHLIGHTER_ALPHA,
): StrokeStyle {
  const style =
    stroke.style ??
    legacyStrokeStyle(stroke.color, stroke.size, stroke.tool, usePressure, highlighterAlpha);
  if (style.tool !== "highlighter") return style;
  const opacity = Math.min(style.opacity, Math.min(1, Math.max(0, highlighterAlpha)));
  return opacity === style.opacity ? style : { ...style, opacity };
}
