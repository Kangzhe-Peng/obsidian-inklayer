/**
 * The interactive drawing engine, shared by the ink note view (`InkView`) and
 * the inline-block editor modal (`InlineInkModal`).
 *
 * Owns the paper-roll surface DOM, the dry/wet canvases, pointer input, tools
 * (pen / highlighter / eraser / select), zoom, undo/redo, and the diagnostic
 * HUD. It knows nothing about files, the text layer, or recognition: hosts
 * subscribe to `onChange` and persist the document however they like.
 *
 * Layout (all inside the host element):
 *
 *   .inkedmark-surface          position:relative, clips
 *     .inkedmark-paper-bg       visible page behind the ink
 *     canvas.dry                pinned to the visible viewport
 *     canvas.wet                pinned to the visible viewport
 *     .inkedmark-scroll         transparent overlay; owns scrolling + input
 *       .inkedmark-paper        spacer that defines the scroll range
 *     .inkedmark-hud            pointer diagnostics (debug only)
 *
 * The canvases are viewport-sized and redrawn on scroll (dry) / per-sample
 * (wet); the scroll overlay provides native scrolling and receives pointer
 * input. World coordinates are derived from the paper spacer's rect, which
 * already folds in both scroll position and horizontal centering.
 */

import { DEFAULT_PAPER_HEIGHT, FALLBACK_PRESSURE, MIN_SAMPLE_DISTANCE } from "../constants";
import { Renderer, type StrokeStyle } from "../canvas/renderer";
import { resolveHighlighterColor } from "../canvas/ink-color";
import type { ViewportState } from "../canvas/viewport";
import {
  imageCenterInPolygon,
  imageCenterInRect,
  imageHitByPoint,
  pointInBounds,
  pointInPolygon,
  polygonBounds,
  rectFromCorners,
  strokeHitByPoint,
  strokeIntersectsPolygon,
  strokeIntersectsRect,
} from "../canvas/hit-test";
import { SpatialIndex } from "../canvas/spatial-index";
import { anchorScrollDelta, clampScale, mergePinchUpdates, type PinchUpdate } from "../canvas/zoom";
import {
  StrokeBuilder,
  type StrokeBuilderOptions,
  mapPressure,
  worldSampleDistance,
} from "../ink/stroke-builder";
import {
  type Bounds,
  type CanvasImage,
  type InkDocument,
  type Stroke,
  type Tool,
  documentBounds,
  ensureDocumentPaper,
  hasCanvasObjects,
  primaryRegion,
  imageBounds,
  strokeBounds,
  strokeCount,
} from "../model/document";
import { type StrokeStyleSnapshotV1, cloneStrokeStyle } from "../model/stroke-style";
import {
  LINK_STICKER_DEFAULT_HEIGHT,
  LINK_STICKER_DEFAULT_WIDTH,
  LINK_STICKER_MIN_HEIGHT,
  LINK_STICKER_MIN_WIDTH,
  linkStickerBounds,
  linkStickerHitByPoint,
  type LinkStickerV1,
  type MarkdownLinkTargetV1,
} from "../model/link-sticker";
import {
  AddImage,
  AddLinkSticker,
  AddStroke,
  ClearRegion,
  CompositeCommand,
  MoveCanvasObjects,
  RemoveCanvasObjects,
  RemoveStrokes,
  ReplaceImages,
  ReplaceLinkStickers,
  ReplaceStrokes,
} from "../model/commands";
import { History } from "../model/history";
import {
  PointerController,
  type PointerControllerCallbacks,
  type PointerDebugRecord,
  type PointerSample,
} from "../input/pointer-controller";
import {
  InputDiagnosticsRecorder,
  type InputFixture,
  type InputFixtureMetadata,
} from "../input/diagnostics";
import { normalizePointerMove } from "../input/input-normalizer";
import {
  shouldRenderWetImmediately,
  visibleWetPoints,
  type WetPreviewScheduling,
} from "../input/wet-preview";
import {
  isPageColorDark,
  normalizePageTemplate,
  normalizePageColor,
  normalizePageTemplateSpacing,
  pageColorCss,
  pageLineColor,
  pageTemplateScreenMetrics,
  type PageColor,
  type PageTemplate,
  type PageTemplateConfigV1,
} from "../model/page-template";
import {
  isPaperWidthPreset,
  normalizePaperWidth,
  paperWidthContainsContent,
  paperFitScale,
  paperHeightForContent,
  pageCountForHeight,
  pageIndexAtY,
  rescaleScrollOffset,
} from "../model/paper-layout";
import {
  clampPdfPageIndex,
  layoutPdfPages,
  pdfPageIndexAtY,
  pdfPageWorldBounds,
  type PdfPageLayout,
} from "../model/pdf-document";
import { referenceThicknessToWorld } from "../model/pen-thickness";
import type { ActiveTool, SelectionShape, ToolbarState } from "./toolbar";
import { PagedBackgroundLayer, type PagedBackgroundRenderProvider } from "./paged-background";

const MAX_DPR = 3;
export { IMMEDIATE_WET_POINT_LIMIT } from "../input/wet-preview";

export interface InkSurfaceOptions {
  /** Fallback logical width for malformed legacy documents; valid docs own their width. */
  paperWidth: number;
  /** Request a `desynchronized` 2D context for the wet layer. */
  desynchronizedCanvas: boolean;
  wetPreviewScheduling: WetPreviewScheduling;
  pointerInputMode: "pointermove" | "raw";
  predictedInk: boolean;
  predictionDistancePx: number;
  highlighterAlpha: number;
  darkTheme: boolean;
  pageTemplate: PageTemplate;
  pageTemplateSpacing: number;
  pageColor: PageColor;
  /** Show the pointer-diagnostics HUD. */
  debug: boolean;
  /** Resolve a vault-relative attachment path to a browser-loadable resource URL. */
  resolveImageSrc?(path: string): string | null;
}

export interface InkSurfaceCallbacks {
  /** Cancel or defer expensive host work while a pen/eraser gesture is active. */
  onInputStart?(): void;
  /** Synchronous, allocation-light dirty marker; must not perform I/O or layout. */
  onMutate?(): void;
  /** Deferred/coalesced work after document mutation (save scheduling, status). */
  onChange(): void;
  /** Something the host may display changed (stroke count, zoom). */
  onStatus?(): void;
  /** Return true to refuse pen input (e.g. the host note is protected). */
  isLocked?(): boolean;
  /** The surface switched tools via keyboard; hosts sync their toolbar. */
  onToolChange?(tool: ActiveTool): void;
  /** Paper geometry or its lock changed; hosts sync the toolbar. */
  onPageTemplateStateChange?(paper: PageTemplateConfigV1): void;
  /** Selection count/shape changed; hosts sync the selection editor. */
  onSelectionChange?(count: number, shape: SelectionShape): void;
  /** The page drawer opened or closed; hosts can suppress overlapping chrome. */
  onDocumentOverviewChange?(open: boolean): void;
  /** The current logical/PDF page changed (zero-based). */
  onPageChange?(pageIndex: number): void;
  /** Activate the Markdown destination stored by a link sticker. */
  onOpenMarkdownLink?(target: MarkdownLinkTargetV1): void;
  /** Copy the Markdown→sticker backlink after creation or an explicit copy action. */
  onCopyLinkSticker?(sticker: LinkStickerV1, pageNumber: number): void;
}

function padBounds(b: Bounds, pad: number): Bounds {
  return { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad };
}

type ResizeCorner = "nw" | "ne" | "se" | "sw";

interface SelectionResizeSession {
  pointerId: number;
  anchor: { x: number; y: number };
  corner: { x: number; y: number };
  beforeStrokes: Stroke[];
  beforeImages: CanvasImage[];
  beforeStickers: LinkStickerV1[];
  factor: number;
}

/** Axis-aligned rectangle from a drag origin to its current point. */
export function selectionBoundsFromCorners(
  origin: { x: number; y: number },
  point: { x: number; y: number },
  _shape: SelectionShape = "rectangle",
): Bounds {
  return rectFromCorners(origin.x, origin.y, point.x, point.y);
}

/** Uniform corner-drag scale with the opposite corner fixed in world space. */
export function selectionScaleFromCorner(
  anchor: { x: number; y: number },
  corner: { x: number; y: number },
  point: { x: number; y: number },
): number {
  const vx = corner.x - anchor.x;
  const vy = corner.y - anchor.y;
  const denominator = vx * vx + vy * vy;
  if (denominator < 0.0001) return 1;
  const projected = ((point.x - anchor.x) * vx + (point.y - anchor.y) * vy) / denominator;
  return Math.min(20, Math.max(0.05, projected));
}

/**
 * Highest numeric `s<N>` id in the document. Seeding the sequence from the max
 * (not the count) prevents duplicate ids after erases: a file holding s1..s10
 * with two erased has 8 strokes, and counting would mint "s9" — which exists.
 */
export function maxStrokeId(doc: InkDocument): number {
  let max = 0;
  for (const region of doc.regions) {
    for (const stroke of region.strokes) {
      const m = /^s(\d+)$/.exec(stroke.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max;
}

export class InkSurface {
  readonly surfaceEl: HTMLElement;
  private readonly paperBgEl: HTMLElement;
  private readonly pagedBackground: PagedBackgroundLayer;
  private readonly imageLayerEl: HTMLElement;
  private readonly linkStickerLayerEl: HTMLElement;
  private readonly selectionHandleLayerEl: HTMLElement;
  private readonly selectionHandles: HTMLButtonElement[] = [];
  private readonly scrollEl: HTMLElement;
  private readonly paperEl: HTMLElement;
  private readonly pageOverlayEl: HTMLElement;
  private readonly pageIndicatorEl: HTMLElement;
  private readonly overviewEl: HTMLElement;
  private readonly overviewListEl: HTMLElement;
  private readonly eraserCursorEl: HTMLElement;
  private readonly hudEl: HTMLElement;

  private doc: InkDocument;
  private renderer: Renderer | null;
  private pointer: PointerController | null;
  private resizeObserver: ResizeObserver | null;
  private readonly disposers: Array<() => void> = [];
  private dryFrame = 0;
  private changeFrame = 0;
  private changePending = false;

  private viewport: ViewportState = { scrollY: 0, scale: 1, width: 0 };
  private offsetX = 0;
  private paperWorldWidth = 0;
  private paperWorldHeight = DEFAULT_PAPER_HEIGHT;
  private pageLayout: PdfPageLayout | null = null;
  private scale = 1;
  /** Page restored from the persisted PDF view state after the first layout. */
  private pendingPageRestore: number | null = null;
  /** Prevent the initial page restore from being treated as a user change. */
  private pagePersistenceReady = false;
  private lastReportedPageIndex: number | null = null;
  /** Fit-to-width scale used to convert preset screen thickness into world units. */
  private referenceFitScale = 1;
  private overviewOpen = false;
  private overviewTab: "pages" | "outline" | "bookmarks" = "pages";
  private overviewRefreshTimer = 0;
  private overviewObserver: IntersectionObserver | null = null;
  private readonly overviewRenders = new Map<Element, AbortController>();
  private pdfProvider: PagedBackgroundRenderProvider | null = null;
  /** Fit mode follows viewport width; manual zoom opts out until reset. */
  private fitToWidth = true;
  private hostDarkTheme: boolean;

  private builder: StrokeBuilder | null = null;
  /** Style captured at pointer-down so mid-stroke UI changes cannot alter it. */
  private activeStrokeStyle: StrokeStyleSnapshotV1 | null = null;
  /** Preset width at fit-to-width, captured so zoom cannot change the wet route mid-stroke. */
  private activeStrokeReferenceScreenWidth: number | null = null;
  private strokeSeq = 0;
  private readonly history = new History();
  private readonly index = new SpatialIndex();
  /** id -> stroke, so index hits resolve in O(1) instead of scanning the region. */
  private readonly strokeById = new Map<string, Stroke>();
  private readonly imageById = new Map<string, CanvasImage>();
  private readonly imageElements = new Map<string, HTMLImageElement>();
  private readonly linkStickerById = new Map<string, LinkStickerV1>();
  private readonly linkStickerElements = new Map<string, HTMLElement>();
  private eraseIds = new Set<string>();
  private eraseLast: { x: number; y: number } | null = null;

  // Selection / move state (select tool).
  private selection = new Set<string>();
  private selectionShape: SelectionShape = "rectangle";
  private selectMode: "none" | "marquee" | "move" = "none";
  private marquee: Bounds | null = null;
  private marqueeOrigin: { x: number; y: number } | null = null;
  private marqueePath: Array<{ x: number; y: number }> = [];
  private moveLast: { x: number; y: number } | null = null;
  private moveDx = 0;
  private moveDy = 0;
  private movePreviewBounds: Bounds | null = null;
  private movePreviewStrokes: Stroke[] = [];
  private linkTapCandidateId: string | null = null;
  private lastLinkStickerActivationAt = -Infinity;
  /** A first-finger drag that has claimed the selected objects instead of panning the page. */
  private touchSelectionMove: {
    pointerId: number;
    start: { x: number; y: number };
    moved: boolean;
  } | null = null;
  private suppressNextLinkStickerClickUntil = -Infinity;
  private selectionFrame = 0;
  private selectionResize: SelectionResizeSession | null = null;
  private selectionResizeFrame = 0;
  private selectionResizePoint: { x: number; y: number } | null = null;

  // Pinch events can arrive faster than the display.  Merge their incremental
  // deltas and do layout + the expensive dry-document redraw at most once/frame.
  private pinchFrame = 0;
  private pendingPinch: PinchUpdate | null = null;

  // Wet-render throttle: coalesce many pointermoves into one draw per frame.
  private wetFrame = 0;
  private pendingPredicted: PointerSample[] = [];
  private recentActualSamples: PointerSample[] = [];

  // Bounded retry for layout() when the host has no size yet (first open).
  private layoutRetries = 0;

  // Diagnostic HUD state.
  private debug: boolean;
  private hudLog: Array<{ k: string; n: number }> = [];
  private hudMoves = 0;
  private hudRawMoves = 0;
  private hudPointerMoves = 0;
  private hudPts = 0;
  private hudMaxGap = 0;
  private hudLastMoveT = 0;
  private hudPressure = 0;
  private hudMaxP = 0;
  private hudPointerType = "";
  private hudPointerId = 0;
  private hudButtons = 0;
  private hudX = 0;
  private hudY = 0;
  private hudTimeStamp = 0;
  private hudTiltX = 0;
  private hudTiltY = 0;
  private hudTwist = 0;
  private hudEventType = "";
  private hudPredicted = 0;
  private hudCoalescedApi = false;
  private hudPredictedApi = false;
  private hudLongGaps = 0;
  private hudSampleCount = 0;
  private hudPressureMin = Infinity;
  private hudPressureSum = 0;
  private hudPressureSumSquares = 0;
  private hudTimer = 0;
  private hudSumDown = 0;
  private hudSumUp = 0;
  private hudSumCancel = 0;
  private readonly inputRecorder = new InputDiagnosticsRecorder();
  private debugBeforeRecording = false;

  /**
   * @param host      element the surface is appended to (a flex column host
   *                  lets `.inkedmark-surface` fill the remaining height)
   * @param toolState shared with the host's Toolbar: the toolbar mutates it in
   *                  place and the surface reads it at gesture time
   */
  constructor(
    host: HTMLElement,
    doc: InkDocument,
    private readonly toolState: ToolbarState,
    private readonly options: InkSurfaceOptions,
    private readonly callbacks: InkSurfaceCallbacks,
  ) {
    this.doc = doc;
    this.debug = options.debug;
    this.hostDarkTheme = options.darkTheme;

    this.surfaceEl = host.createDiv({ cls: "inkedmark-surface" });
    this.paperBgEl = this.surfaceEl.createDiv({ cls: "inkedmark-paper-bg" });
    this.pagedBackground = new PagedBackgroundLayer(
      this.surfaceEl.createDiv({ cls: "inkedmark-pdf-layer" }),
    );
    this.imageLayerEl = this.surfaceEl.createDiv({ cls: "inkedmark-image-layer" });
    const dryCanvas = this.surfaceEl.createEl("canvas", {
      cls: "inkedmark-canvas inkedmark-canvas-dry",
    });
    const wetHeadCanvas = this.surfaceEl.createEl("canvas", {
      cls: "inkedmark-canvas inkedmark-canvas-wet-head",
    });
    const wetCanvas = this.surfaceEl.createEl("canvas", {
      cls: "inkedmark-canvas inkedmark-canvas-wet",
    });
    this.linkStickerLayerEl = this.surfaceEl.createDiv({ cls: "inkedmark-link-sticker-layer" });
    this.scrollEl = this.surfaceEl.createDiv({ cls: "inkedmark-scroll" });
    this.paperEl = this.scrollEl.createDiv({ cls: "inkedmark-paper" });
    this.pageOverlayEl = this.paperEl.createDiv({ cls: "inkedmark-page-overlay" });
    this.selectionHandleLayerEl = this.surfaceEl.createDiv({
      cls: "inkedmark-selection-handle-layer",
    });
    for (const corner of ["nw", "ne", "se", "sw"] as const) {
      const handle = this.selectionHandleLayerEl.createEl("button", {
        cls: `inkedmark-selection-handle is-${corner}`,
      });
      handle.dataset.corner = corner;
      handle.setAttribute("aria-label", `从${corner}角缩放选区`);
      handle.addEventListener("pointerdown", (event) => this.startSelectionResize(event, corner));
      handle.addEventListener("pointermove", (event) => this.moveSelectionResize(event));
      handle.addEventListener("pointerup", (event) => this.endSelectionResize(event));
      handle.addEventListener("pointercancel", () => this.cancelSelectionResize());
      this.selectionHandles.push(handle);
    }
    this.eraserCursorEl = this.surfaceEl.createDiv({ cls: "inkedmark-eraser-cursor" });
    this.pageIndicatorEl = this.surfaceEl.createDiv({ cls: "inkedmark-page-indicator" });
    this.overviewEl = this.surfaceEl.createDiv({ cls: "inkedmark-document-overview" });
    const overviewHeader = this.overviewEl.createDiv({ cls: "inkedmark-document-overview-header" });
    overviewHeader.createSpan({ text: "文档概览" });
    const overviewClose = overviewHeader.createEl("button", { text: "×" });
    overviewClose.setAttribute("aria-label", "关闭文档概览");
    overviewClose.addEventListener("click", () => this.setDocumentOverview(false));
    const overviewTabs = this.overviewEl.createDiv({ cls: "inkedmark-document-overview-tabs" });
    const tabs = [
      ["pages", "文档概览"],
      ["outline", "标题跳转"],
      ["bookmarks", "收藏页面"],
    ] as const;
    for (const [tab, label] of tabs) {
      const button = overviewTabs.createEl("button", { text: label });
      button.dataset.tab = tab;
      button.toggleClass("is-active", tab === this.overviewTab);
      button.addEventListener("click", () => {
        const revealCurrentPage = tab === "pages" && this.overviewTab !== "pages";
        this.overviewTab = tab;
        for (const sibling of overviewTabs.querySelectorAll("button")) {
          sibling.classList.toggle("is-active", sibling === button);
        }
        this.refreshOverview(revealCurrentPage);
      });
    }
    this.overviewListEl = this.overviewEl.createDiv({ cls: "inkedmark-document-overview-list" });
    this.hudEl = this.surfaceEl.createDiv({ cls: "inkedmark-hud" });
    this.hudEl.style.display = this.debug ? "" : "none";

    this.renderer = new Renderer(dryCanvas, wetHeadCanvas, wetCanvas, options.desynchronizedCanvas);
    this.renderer.highlighterAlpha = options.highlighterAlpha;
    this.renderer.darkTheme = options.darkTheme;

    this.pointer = new PointerController(
      this.scrollEl,
      (cx, cy) => this.toWorld(cx, cy),
      this.pointerCallbacks,
      { usePointerRawUpdate: options.pointerInputMode === "raw" },
    );
    this.pointer.attach();

    const onScroll = (): void => this.onScroll();
    this.scrollEl.addEventListener("scroll", onScroll);
    this.disposers.push(() => this.scrollEl.removeEventListener("scroll", onScroll));
    this.scrollEl.addEventListener("pointermove", this.onEraserPointerMove);
    this.scrollEl.addEventListener("pointerleave", this.hideEraserCursor);
    this.surfaceEl.addEventListener("click", this.onSurfaceLinkStickerClick);
    this.surfaceEl.addEventListener("pointerdown", this.onTouchSelectionPointerDown, true);
    this.surfaceEl.addEventListener("pointermove", this.onTouchSelectionPointerMove, true);
    this.surfaceEl.addEventListener("pointerup", this.onTouchSelectionPointerUp, true);
    this.surfaceEl.addEventListener("pointercancel", this.onTouchSelectionPointerCancel, true);
    this.disposers.push(() => {
      this.scrollEl.removeEventListener("pointermove", this.onEraserPointerMove);
      this.scrollEl.removeEventListener("pointerleave", this.hideEraserCursor);
      this.surfaceEl.removeEventListener("click", this.onSurfaceLinkStickerClick);
      this.surfaceEl.removeEventListener("pointerdown", this.onTouchSelectionPointerDown, true);
      this.surfaceEl.removeEventListener("pointermove", this.onTouchSelectionPointerMove, true);
      this.surfaceEl.removeEventListener("pointerup", this.onTouchSelectionPointerUp, true);
      this.surfaceEl.removeEventListener("pointercancel", this.onTouchSelectionPointerCancel, true);
    });

    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(this.surfaceEl);

    this.setDocument(doc);
  }

  /** Release listeners, observers and pending frames. The DOM is left to the host. */
  destroy(): void {
    this.cancelTouchSelectionMove();
    if (this.dryFrame) window.cancelAnimationFrame(this.dryFrame);
    if (this.hudTimer) window.clearTimeout(this.hudTimer);
    if (this.wetFrame) window.cancelAnimationFrame(this.wetFrame);
    if (this.changeFrame) window.cancelAnimationFrame(this.changeFrame);
    if (this.pinchFrame) window.cancelAnimationFrame(this.pinchFrame);
    if (this.selectionFrame) window.cancelAnimationFrame(this.selectionFrame);
    if (this.selectionResizeFrame) window.cancelAnimationFrame(this.selectionResizeFrame);
    this.cancelOverviewWork();
    this.dryFrame = this.hudTimer = this.wetFrame = 0;
    this.changeFrame = 0;
    this.pinchFrame = 0;
    this.selectionFrame = 0;
    this.selectionResizeFrame = 0;
    this.flushChanged();
    this.pointer?.detach();
    this.pointer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.pagedBackground.destroy();
    this.renderer = null;
  }

  // --- Document -------------------------------------------------------------

  /** Replace the edited document (history is reset). The surface mutates `doc` in place. */
  setDocument(doc: InkDocument): void {
    this.cancelTouchSelectionMove();
    this.cancelOverviewWork();
    this.doc = doc;
    this.doc.images ??= [];
    this.doc.linkStickers ??= [];
    this.doc.pageBookmarks ??= [];
    this.pageLayout = doc.pdf ? layoutPdfPages(doc.pdf) : null;
    this.surfaceEl.toggleClass("is-pdf", this.pageLayout !== null);
    this.doc.view.width = this.pageLayout
      ? this.pageLayout.width
      : normalizePaperWidth(this.doc.view.width, this.options.paperWidth);
    this.paperWorldWidth = this.doc.view.width;
    this.fitToWidth = true;
    this.scale = 1;
    this.pendingPageRestore = this.pageLayout
      ? clampPdfPageIndex(this.doc.view.pageIndex, this.pageLayout.pages.length)
      : null;
    this.pagePersistenceReady = false;
    this.lastReportedPageIndex = null;
    this.scrollEl.scrollTo({ top: 0, left: 0 });
    const paper = ensureDocumentPaper(
      doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    this.applyPageTemplate(paper);
    this.strokeSeq = maxStrokeId(doc);
    this.history.clear();
    this.selection = new Set();
    this.eraseIds = new Set();
    this.rebuildIndex();
    this.emitSelectionState();
    this.layout();
    this.callbacks.onStatus?.();
  }

  /** Attach/detach a lazy renderer without changing the shared ink document. */
  setPagedBackgroundProvider(provider: PagedBackgroundRenderProvider | null): void {
    this.pdfProvider = provider;
    this.pagedBackground.setProvider(provider);
    this.syncViewport();
    if (this.overviewOpen) this.refreshOverview();
  }

  get isPdfDocument(): boolean {
    return this.pageLayout !== null;
  }

  get document(): InkDocument {
    return this.doc;
  }

  get zoom(): number {
    return this.scale;
  }

  strokeCount(): number {
    return strokeCount(this.doc);
  }

  imageCount(): number {
    return (this.doc.images ?? []).length;
  }

  linkStickerCount(): number {
    return (this.doc.linkStickers ?? []).length;
  }

  /**
   * Create a linked-note sticker for the current selection, or for the current
   * page when the selection is empty. The latter is the blank-page workflow.
   */
  createLinkSticker(target: MarkdownLinkTargetV1): LinkStickerV1 | null {
    if (this.callbacks.isLocked?.()) return null;
    const selectedBounds = this.selectionBounds();
    const pageBounds = this.currentPageBounds();
    const pageWidth = pageBounds.maxX - pageBounds.minX;
    const width = Math.max(
      LINK_STICKER_MIN_WIDTH,
      Math.min(LINK_STICKER_DEFAULT_WIDTH, pageWidth - 24),
    );
    const height = LINK_STICKER_DEFAULT_HEIGHT;
    const inset = 12;
    const gap = 14;
    const maxX = Math.max(pageBounds.minX + inset, pageBounds.maxX - width - inset);
    const maxY = Math.max(pageBounds.minY + inset, pageBounds.maxY - height - inset);
    const viewportHeight = this.surfaceEl.clientHeight / (this.scale || 1);
    const viewportCenterY = this.viewport.scrollY + viewportHeight / 2;
    const preferredX = selectedBounds
      ? selectedBounds.maxX + gap
      : pageBounds.minX + (pageWidth - width) / 2;
    const preferredY = selectedBounds ? selectedBounds.minY : viewportCenterY - height / 2;
    const x = Math.min(
      Math.max(pageBounds.minX + inset, preferredX <= maxX ? preferredX : pageBounds.minX + inset),
      maxX,
    );
    const y = Math.min(Math.max(pageBounds.minY + inset, preferredY), maxY);
    let id = `lnk-${Date.now().toString(36)}`;
    let suffix = 1;
    while (this.linkStickerById.has(id)) id = `lnk-${Date.now().toString(36)}-${suffix++}`;
    const sticker: LinkStickerV1 = {
      id,
      target: { ...target },
      x,
      y,
      width,
      height,
      ...(this.selection.size > 0 ? { sourceObjectIds: [...this.selection] } : {}),
    };
    this.history.push(this.doc, new AddLinkSticker(sticker));
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    if (paper.template !== "plain" && !paper.locked) {
      paper.locked = true;
      this.callbacks.onPageTemplateStateChange?.(paper);
    }
    this.rebuildIndex();
    this.ensurePaperSize();
    this.selection = new Set([sticker.id]);
    this.toolState.tool = "select";
    this.callbacks.onToolChange?.("select");
    this.emitSelectionState();
    this.renderDry();
    this.changed();
    this.callbacks.onCopyLinkSticker?.(sticker, this.pageNumberAtY(sticker.y + sticker.height / 2));
    return sticker;
  }

  /** Copy the backlink for the topmost selected sticker. */
  copySelectedLinkSticker(): boolean {
    const sticker = [...(this.doc.linkStickers ?? [])]
      .reverse()
      .find((candidate) => this.selection.has(candidate.id));
    if (!sticker) return false;
    this.callbacks.onCopyLinkSticker?.(sticker, this.pageNumberAtY(sticker.y + sticker.height / 2));
    return true;
  }

  /** Refresh sticker DOM and selection caches after an external metadata rewrite. */
  refreshLinkStickers(): void {
    this.rebuildIndex();
    this.renderDry();
  }

  /** Scroll to, select and briefly emphasize a sticker opened from a Markdown backlink. */
  focusLinkSticker(id: string): boolean {
    const sticker = this.linkStickerById.get(id);
    if (!sticker) return false;
    const viewportHeight = this.surfaceEl.clientHeight / (this.scale || 1);
    const centerY = sticker.y + sticker.height / 2;
    const targetWorldY = Math.max(0, centerY - viewportHeight / 2);
    this.scrollEl.scrollTo({ top: targetWorldY * this.scale, behavior: "smooth" });
    this.selection = new Set([sticker.id]);
    this.toolState.tool = "select";
    this.callbacks.onToolChange?.("select");
    this.emitSelectionState();
    this.renderDry();
    const element = this.linkStickerElements.get(sticker.id);
    element?.addClass("is-link-target");
    window.setTimeout(() => element?.removeClass("is-link-target"), 1600);
    return true;
  }

  /** Add a decoded attachment at the visible viewport centre and select it. */
  insertImage(
    source: Pick<CanvasImage, "id" | "path" | "alt" | "originalWidth" | "originalHeight">,
  ): boolean {
    if (this.callbacks.isLocked?.()) return false;
    if (this.imageById.has(source.id)) return false;
    const visibleHeight = this.surfaceEl.clientHeight / (this.scale || 1);
    const pageBounds = this.currentPageBounds();
    const pageWidth = pageBounds.maxX - pageBounds.minX;
    const maxWidth = Math.max(64, pageWidth * 0.8);
    const maxHeight = Math.max(64, visibleHeight * 0.75);
    const factor = Math.min(1, maxWidth / source.originalWidth, maxHeight / source.originalHeight);
    const width = Math.max(16, source.originalWidth * factor);
    const height = Math.max(16, source.originalHeight * factor);
    const cascade = ((this.doc.images ?? []).length % 6) * 18;
    const viewportCenterY = this.viewport.scrollY + visibleHeight / 2;
    const centeredY = viewportCenterY - height / 2 + cascade;
    const minY = pageBounds.minY;
    const maxY = Math.max(minY, pageBounds.maxY - height);
    const image: CanvasImage = {
      ...source,
      x: Math.min(
        Math.max(pageBounds.minX, pageBounds.minX + (pageWidth - width) / 2 + cascade),
        Math.max(pageBounds.minX, pageBounds.maxX - width),
      ),
      y: Math.min(Math.max(minY, centeredY), maxY),
      width,
      height,
    };
    this.history.push(this.doc, new AddImage(image));
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    if (paper.template !== "plain" && !paper.locked) {
      paper.locked = true;
      this.callbacks.onPageTemplateStateChange?.(paper);
    }
    this.rebuildIndex();
    this.ensurePaperSize();
    this.selection = new Set([image.id]);
    this.toolState.tool = "select";
    this.callbacks.onToolChange?.("select");
    this.emitSelectionState();
    this.renderDry();
    this.changed();
    return true;
  }

  /** Open or close the page-thumbnail drawer. */
  toggleDocumentOverview(): boolean {
    this.setDocumentOverview(!this.overviewOpen);
    return this.overviewOpen;
  }

  private setDocumentOverview(open: boolean): void {
    const wasOpen = this.overviewOpen;
    this.overviewOpen = open;
    this.overviewEl.toggleClass("is-open", open);
    if (open) this.refreshOverview(!wasOpen && this.overviewTab === "pages");
    else this.cancelOverviewWork();
    this.callbacks.onDocumentOverviewChange?.(open);
  }

  private rebuildIndex(): void {
    const strokes = primaryRegion(this.doc).strokes;
    this.index.rebuild(strokes);
    this.strokeById.clear();
    for (const stroke of strokes) this.strokeById.set(stroke.id, stroke);
    this.imageById.clear();
    for (const image of this.doc.images ?? []) this.imageById.set(image.id, image);
    this.linkStickerById.clear();
    for (const sticker of this.doc.linkStickers ?? [])
      this.linkStickerById.set(sticker.id, sticker);
    this.syncImageElements();
    this.syncLinkStickerElements();
    this.renderer?.invalidateStrokeCache();
  }

  private syncImageElements(): void {
    const images = this.doc.images ?? [];
    const live = new Set(images.map((image) => image.id));
    for (const [id, element] of this.imageElements) {
      if (live.has(id)) continue;
      element.remove();
      this.imageElements.delete(id);
    }
    for (const image of images) {
      let element = this.imageElements.get(image.id);
      if (!element) {
        element = this.imageLayerEl.createEl("img", { cls: "inkedmark-canvas-image" });
        element.draggable = false;
        element.addEventListener("error", () => element?.addClass("is-missing"));
        this.imageElements.set(image.id, element);
      }
      element.alt = image.alt;
      if (element.dataset.inkPath !== image.path) {
        element.dataset.inkPath = image.path;
        element.removeClass("is-missing");
        const resolved = this.options.resolveImageSrc?.(image.path);
        if (resolved) element.src = resolved;
        else element.addClass("is-missing");
      }
    }
    this.renderImages();
  }

  private renderImages(): void {
    const moving = this.selectMode === "move";
    const top = this.viewport.scrollY;
    const bottom = top + this.surfaceEl.clientHeight / (this.scale || 1);
    for (const image of this.doc.images ?? []) {
      const element = this.imageElements.get(image.id);
      if (!element) continue;
      const selectedMoving = moving && this.selection.has(image.id);
      const dx = selectedMoving ? this.moveDx : 0;
      const dy = selectedMoving ? this.moveDy : 0;
      const y = image.y + dy;
      const visible = y + image.height >= top && y <= bottom;
      element.style.display = visible ? "block" : "none";
      element.style.left = String(this.offsetX + (image.x + dx) * this.scale) + "px";
      element.style.top = String((y - top) * this.scale) + "px";
      element.style.width = String(image.width * this.scale) + "px";
      element.style.height = String(image.height * this.scale) + "px";
      element.toggleClass("is-selected", this.selection.has(image.id));
    }
    this.renderLinkStickers();
  }

  private syncLinkStickerElements(): void {
    const stickers = this.doc.linkStickers ?? [];
    const live = new Set(stickers.map((sticker) => sticker.id));
    for (const [id, element] of this.linkStickerElements) {
      if (live.has(id)) continue;
      element.remove();
      this.linkStickerElements.delete(id);
    }
    for (const sticker of stickers) {
      let element = this.linkStickerElements.get(sticker.id);
      if (!element) {
        element = this.linkStickerLayerEl.createDiv({ cls: "inkedmark-link-sticker" });
        element.createSpan({ cls: "inkedmark-link-sticker-chain", text: "🔗" });
        const copy = element.createDiv({ cls: "inkedmark-link-sticker-copy" });
        copy.createSpan({ cls: "inkedmark-link-sticker-title" });
        copy.createSpan({ cls: "inkedmark-link-sticker-meta" });
        element.createSpan({ cls: "inkedmark-link-sticker-fold" });
        this.linkStickerElements.set(sticker.id, element);
      }
      element.dataset.linkStickerId = sticker.id;
      element.setAttribute("role", "link");
      element.setAttribute("aria-label", `Open linked Markdown note: ${sticker.target.label}`);
      element
        .querySelector<HTMLElement>(".inkedmark-link-sticker-title")
        ?.setText(sticker.target.label);
      element
        .querySelector<HTMLElement>(".inkedmark-link-sticker-meta")
        ?.setText(`p.${this.pageNumberAtY(sticker.y + sticker.height / 2)}`);
    }
    this.renderLinkStickers();
  }

  private renderLinkStickers(): void {
    const moving = this.selectMode === "move";
    const top = this.viewport.scrollY;
    const bottom = top + this.surfaceEl.clientHeight / (this.scale || 1);
    for (const sticker of this.doc.linkStickers ?? []) {
      const element = this.linkStickerElements.get(sticker.id);
      if (!element) continue;
      const selectedMoving = moving && this.selection.has(sticker.id);
      const dx = selectedMoving ? this.moveDx : 0;
      const dy = selectedMoving ? this.moveDy : 0;
      const y = sticker.y + dy;
      const visible = y + sticker.height >= top && y <= bottom;
      element.style.display = visible ? "flex" : "none";
      element.style.left = `${this.offsetX + (sticker.x + dx) * this.scale}px`;
      element.style.top = `${(y - top) * this.scale}px`;
      element.style.width = `${sticker.width * this.scale}px`;
      element.style.height = `${sticker.height * this.scale}px`;
      element.toggleClass("is-selected", this.selection.has(sticker.id));
      element.toggleClass("is-compact", sticker.width < 96 || sticker.height < 44);
      element.toggleClass("is-icon-only", sticker.width < 72 || sticker.height < 34);
    }
  }

  private changed(refreshOverview = true): void {
    this.callbacks.onMutate?.();
    if (refreshOverview && this.overviewOpen) this.scheduleOverviewRefresh();
    this.changePending = true;
    if (this.changeFrame) return;
    this.changeFrame = window.requestAnimationFrame(() => {
      this.changeFrame = 0;
      this.flushChanged();
    });
  }

  private flushChanged(): void {
    if (!this.changePending) return;
    this.changePending = false;
    this.callbacks.onStatus?.();
    this.callbacks.onChange();
  }

  // --- Host-facing controls -------------------------------------------------

  setDarkTheme(dark: boolean): void {
    if (!this.renderer) return;
    this.hostDarkTheme = dark;
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    this.applyPageTemplate(paper);
    this.renderDry();
  }

  /** Fit the immutable paper width to the viewport and scroll back to the top. */
  resetView(): void {
    this.fitToWidth = true;
    this.pendingPageRestore = null;
    if (this.pageLayout) this.lastReportedPageIndex = null;
    this.scrollEl.scrollTo({ top: 0, left: 0 });
    this.layout();
    this.callbacks.onStatus?.();
  }

  zoomIn(): void {
    this.zoomBy(1.25);
  }

  zoomOut(): void {
    this.zoomBy(1 / 1.25);
  }

  setTool(tool: ActiveTool): void {
    this.toolState.tool = tool;
    if (tool !== "eraser") this.hideEraserCursor();
    if (tool !== "select") this.clearSelection();
  }

  setSelectionShape(shape: SelectionShape): void {
    this.selectionShape = shape;
    this.emitSelectionState();
  }

  recolorSelection(color: string): boolean {
    const normalized = /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null;
    if (!normalized) return false;
    return this.editSelection("Change selection colour", (stroke) => {
      stroke.color = normalized;
      if (stroke.style) stroke.style.color = normalized;
    });
  }

  scaleSelection(factor: number): boolean {
    const bounds = this.selectionBounds();
    if (!bounds || !Number.isFinite(factor) || factor <= 0) return false;
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    const beforeStrokes = this.selectedStrokes().map(cloneSelectionStroke);
    const afterStrokes = beforeStrokes.map(cloneSelectionStroke);
    for (const stroke of afterStrokes) {
      for (let i = 0; i < stroke.pts.length; i += 3) {
        stroke.pts[i] = cx + (stroke.pts[i] - cx) * factor;
        stroke.pts[i + 1] = cy + (stroke.pts[i + 1] - cy) * factor;
      }
      // Geometric scaling includes the complete stroke envelope, not only its
      // centerline coordinates.
      stroke.size = Math.min(128, Math.max(0.05, stroke.size * factor));
      if (stroke.style) stroke.style.size = stroke.size;
    }
    const beforeImages = this.selectedImages().map(cloneSelectionImage);
    const afterImages = beforeImages.map((image) => ({
      ...image,
      x: cx + (image.x - cx) * factor,
      y: cy + (image.y - cy) * factor,
      width: Math.max(1, image.width * factor),
      height: Math.max(1, image.height * factor),
    }));
    const beforeStickers = this.selectedLinkStickers().map(cloneSelectionLinkSticker);
    const afterStickers = beforeStickers.map((sticker) => ({
      ...cloneSelectionLinkSticker(sticker),
      x: cx + (sticker.x - cx) * factor,
      y: cy + (sticker.y - cy) * factor,
      width: Math.max(LINK_STICKER_MIN_WIDTH, sticker.width * factor),
      height: Math.max(LINK_STICKER_MIN_HEIGHT, sticker.height * factor),
    }));
    const commands = [];
    if (beforeStrokes.length > 0) {
      commands.push(new ReplaceStrokes(beforeStrokes, afterStrokes, "Resize selection"));
    }
    if (beforeImages.length > 0) {
      commands.push(new ReplaceImages(beforeImages, afterImages, "Resize selection"));
    }
    if (beforeStickers.length > 0) {
      commands.push(new ReplaceLinkStickers(beforeStickers, afterStickers, "Resize selection"));
    }
    if (commands.length === 0) return false;
    this.history.push(this.doc, new CompositeCommand(commands, "Resize selection"));
    this.rebuildIndex();
    this.ensurePaperSize();
    this.renderDry();
    this.changed();
    return true;
  }

  scaleSelectionThickness(factor: number): boolean {
    if (!Number.isFinite(factor) || factor <= 0) return false;
    return this.editSelection("Change selection thickness", (stroke) => {
      const next = Math.min(64, Math.max(0.25, stroke.size * factor));
      stroke.size = next;
      if (stroke.style) stroke.style.size = next;
    });
  }

  deleteSelected(): boolean {
    if (this.selection.size === 0) return false;
    this.deleteSelection();
    return true;
  }

  setEraserSize(size: number): void {
    this.toolState.eraserSize = size;
    this.eraserCursorEl.style.width = `${size}px`;
    this.eraserCursorEl.style.height = `${size}px`;
  }

  /** Change document geometry only when every existing stroke remains safely inside it. */
  setPaperWidth(width: number): boolean {
    if (this.pageLayout) return false;
    if (!isPaperWidthPreset(width)) return false;
    if (this.doc.view.width === width) return true;
    const bounds = documentBounds(this.doc);
    if (!paperWidthContainsContent(width, bounds?.maxX ?? null)) return false;
    this.doc.view.width = width;
    this.paperWorldWidth = width;
    this.fitToWidth = true;
    this.layout();
    this.changed();
    return true;
  }

  setPageTemplate(template: PageTemplate, spacing: number): boolean {
    if (this.pageLayout) return false;
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    if (paper.locked) return false;
    paper.template = normalizePageTemplate(template);
    paper.spacing = normalizePageTemplateSpacing(spacing);
    // Once canvas content exists, each accepted ruled/grid adjustment is immediately
    // frozen again. A second change requires another explicit unlock.
    if (paper.template !== "plain" && hasCanvasObjects(this.doc)) {
      paper.locked = true;
    }
    this.applyPageTemplate(paper);
    this.callbacks.onPageTemplateStateChange?.({ ...paper });
    this.changed();
    return true;
  }

  setPageColor(color: PageColor): boolean {
    if (this.pageLayout) return false;
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    const next = normalizePageColor(color, paper.color);
    if (paper.color === next) return true;
    paper.color = next;
    this.applyPageTemplate(paper);
    this.callbacks.onPageTemplateStateChange?.({ ...paper });
    this.changed();
    return true;
  }

  setPageTemplateLocked(locked: boolean): boolean {
    if (this.pageLayout) return false;
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    if (paper.locked === locked) return true;
    paper.locked = locked;
    this.callbacks.onPageTemplateStateChange?.({ ...paper });
    this.changed();
    return true;
  }

  private applyPageTemplate(paper: PageTemplateConfigV1): void {
    this.paperBgEl.toggleClass("is-template-ruled", paper.template === "ruled");
    this.paperBgEl.toggleClass("is-template-grid", paper.template === "grid");
    this.paperBgEl.setCssProps({
      "--inkedmark-paper-spacing": `${paper.spacing * this.scale}px`,
      "--inkedmark-paper-color": pageColorCss(paper.color),
      "--inkedmark-paper-line": pageLineColor(paper.color, this.hostDarkTheme),
    });
    // PDF pages are opaque rendered paper. Keep ink colors literal so a black
    // stroke never adapts to white just because Obsidian uses a dark theme.
    if (this.renderer) {
      this.renderer.darkTheme = this.pageLayout
        ? false
        : isPageColorDark(paper.color, this.hostDarkTheme);
    }
  }

  /** Enable/disable the on-screen pointer-event overlay (also resets counters). */
  setDebug(enabled: boolean): void {
    this.debug = enabled;
    if (enabled) {
      this.hudLog = [];
      this.hudSumDown = 0;
      this.hudSumUp = 0;
      this.hudSumCancel = 0;
      this.hudMoves = 0;
      this.hudPts = 0;
      this.hudPredicted = 0;
      this.hudMaxGap = 0;
      this.hudLastMoveT = 0;
      this.hudMaxP = 0;
      this.hudLongGaps = 0;
      this.hudSampleCount = 0;
      this.hudPressureMin = Infinity;
      this.hudPressureSum = 0;
      this.hudPressureSumSquares = 0;
      this.hudCoalescedApi = false;
      this.hudPredictedApi = false;
    }
    if (!enabled && this.hudTimer) {
      window.clearTimeout(this.hudTimer);
      this.hudTimer = 0;
    }
    this.hudEl.style.display = enabled ? "" : "none";
    if (enabled) this.renderHud();
  }

  /**
   * Keyboard shortcuts (undo/redo, delete selection, tool letters). Returns
   * true when the event was consumed. Hosts decide which element listens.
   */
  handleKeyDown(event: KeyboardEvent): boolean {
    const target = event.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
      return false;
    }

    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) this.redo();
      else this.undo();
      return true;
    }

    if ((event.key === "Delete" || event.key === "Backspace") && this.selection.size > 0) {
      event.preventDefault();
      this.deleteSelection();
      return true;
    }

    const tool = ({ p: "pen", h: "highlighter", e: "eraser", v: "select" } as const)[
      event.key.toLowerCase()
    ];
    if (!tool || mod || event.altKey) return false;
    this.setTool(tool);
    this.callbacks.onToolChange?.(tool);
    return true;
  }

  // --- Layout / rendering ---------------------------------------------------

  layout(): void {
    if (!this.renderer) return;
    const cssW = this.surfaceEl.clientWidth;
    const cssH = this.surfaceEl.clientHeight;
    if (cssW === 0 || cssH === 0) {
      // First-open race: the host may not be attached/measured yet (a blank
      // canvas until something re-triggers layout). Retry briefly; the
      // ResizeObserver covers anything slower than this.
      if (this.layoutRetries < 60) {
        this.layoutRetries++;
        window.requestAnimationFrame(() => this.layout());
      }
      return;
    }
    this.layoutRetries = 0;

    const previousScale = this.scale || 1;
    const previousScrollTop = this.scrollEl.scrollTop;
    const previousScrollLeft = this.scrollEl.scrollLeft;
    // Paper width is document geometry. A viewport may only change its scale,
    // never redefine the world-coordinate range under existing handwriting.
    this.paperWorldWidth = this.pageLayout
      ? this.pageLayout.width
      : normalizePaperWidth(this.doc.view.width, this.options.paperWidth);
    this.doc.view.width = this.paperWorldWidth;
    this.referenceFitScale = paperFitScale(this.paperWorldWidth, cssW);
    if (this.fitToWidth) this.scale = this.referenceFitScale;
    this.ensurePaperSize();

    if (this.scale !== previousScale) {
      this.scrollEl.scrollTop = rescaleScrollOffset(previousScrollTop, previousScale, this.scale);
      this.scrollEl.scrollLeft = this.fitToWidth
        ? 0
        : rescaleScrollOffset(previousScrollLeft, previousScale, this.scale);
    }
    this.restorePendingPage();

    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    this.renderer.resize(cssW, cssH, dpr);
    this.syncViewport();
    this.renderDry();
  }

  /** Size the paper spacer (scroll range) in scaled/screen px. */
  private ensurePaperSize(recomputeContentBounds = true): void {
    const bounds = recomputeContentBounds && !this.pageLayout ? documentBounds(this.doc) : null;
    // Height is deterministic document geometry: the initial roll plus
    // content-driven growth. A taller device viewport must not enlarge it.
    if (this.pageLayout) this.paperWorldHeight = this.pageLayout.height;
    else if (recomputeContentBounds)
      this.paperWorldHeight = paperHeightForContent(bounds?.maxY ?? null);
    this.paperEl.setCssStyles({
      width: `${Math.ceil(this.paperWorldWidth * this.scale)}px`,
      height: `${Math.ceil(this.paperWorldHeight * this.scale)}px`,
    });
    this.refreshPageChrome();
  }

  /** Restore a persisted PDF page once the surface has a measurable viewport. */
  private restorePendingPage(): void {
    if (!this.pageLayout || this.pendingPageRestore === null) {
      this.pagePersistenceReady = true;
      this.lastReportedPageIndex = this.pageLayout ? this.currentPageIndex() : null;
      return;
    }
    const page = this.pageLayout.pages[this.pendingPageRestore];
    this.pendingPageRestore = null;
    if (page) this.scrollEl.scrollTop = page.y * this.scale;
    this.lastReportedPageIndex = this.currentPageIndex();
    this.pagePersistenceReady = true;
    this.updateCurrentPage();
  }

  /**
   * Pen-up hot path: grow from only the new stroke. Re-scanning every point in
   * the document and forcing layout after each short stroke caused increasing
   * inter-stroke stalls on tablets.
   */
  private growPaperForStroke(stroke: Stroke): void {
    if (this.pageLayout) return;
    const bounds = strokeBounds(stroke);
    if (!bounds) return;
    const requiredHeight = paperHeightForContent(bounds.maxY);
    if (requiredHeight <= this.paperWorldHeight) return;
    this.paperWorldHeight = requiredHeight;
    this.paperEl.style.height = `${Math.ceil(this.paperWorldHeight * this.scale)}px`;
    this.refreshPageChrome();
  }

  private refreshPageChrome(): void {
    const count = this.pageLayout?.pages.length ?? pageCountForHeight(this.paperWorldHeight);
    this.pageOverlayEl.empty();
    for (let page = 0; page < count; page++) {
      const marker = this.pageOverlayEl.createDiv({ cls: "inkedmark-page-marker" });
      const pageTop = this.pageLayout?.pages[page]?.y ?? page * DEFAULT_PAPER_HEIGHT;
      marker.style.top = `${Math.round(pageTop * this.scale)}px`;
      if (page === 0) marker.addClass("is-first");
    }
    this.updateCurrentPage();
    if (this.overviewOpen) this.scheduleOverviewRefresh();
  }

  private updateCurrentPage(): void {
    const count = this.pageLayout?.pages.length ?? pageCountForHeight(this.paperWorldHeight);
    const page = this.currentPageIndex();
    this.pageIndicatorEl.setText(`第${page + 1} / ${count} 页`);
    for (const item of this.overviewListEl.querySelectorAll<HTMLElement>("[data-page-index]")) {
      item.classList.toggle("is-current", Number(item.dataset.pageIndex) === page);
    }
    if (this.pageLayout && this.pagePersistenceReady && this.lastReportedPageIndex !== page) {
      this.lastReportedPageIndex = page;
      this.callbacks.onPageChange?.(page);
    }
  }

  /** Zero-based page at the visual center of the current viewport. */
  currentPageIndex(): number {
    const viewportMiddleY =
      (this.scrollEl.scrollTop + this.surfaceEl.clientHeight / 2) / (this.scale || 1);
    if (this.pageLayout) return pdfPageIndexAtY(this.pageLayout, viewportMiddleY);
    return pageIndexAtY(viewportMiddleY, pageCountForHeight(this.paperWorldHeight));
  }

  private pageNumberAtY(y: number): number {
    const index = this.pageLayout
      ? pdfPageIndexAtY(this.pageLayout, y)
      : pageIndexAtY(y, pageCountForHeight(this.paperWorldHeight));
    return Math.max(0, index) + 1;
  }

  /** World-space bounds of the current logical/PDF page. */
  currentPageBounds(): Bounds {
    const page = this.currentPageIndex();
    if (this.pageLayout) {
      return (
        pdfPageWorldBounds(this.pageLayout, page) ?? {
          minX: 0,
          minY: 0,
          maxX: this.paperWorldWidth,
          maxY: this.paperWorldHeight,
        }
      );
    }
    const minY = page * DEFAULT_PAPER_HEIGHT;
    return {
      minX: 0,
      minY,
      maxX: this.paperWorldWidth,
      maxY: minY + DEFAULT_PAPER_HEIGHT,
    };
  }

  private scheduleOverviewRefresh(): void {
    window.clearTimeout(this.overviewRefreshTimer);
    this.overviewRefreshTimer = window.setTimeout(() => {
      this.overviewRefreshTimer = 0;
      this.refreshOverview();
    }, 180);
  }

  private cancelOverviewWork(): void {
    window.clearTimeout(this.overviewRefreshTimer);
    this.overviewRefreshTimer = 0;
    this.overviewObserver?.disconnect();
    this.overviewObserver = null;
    for (const abort of this.overviewRenders.values()) abort.abort();
    this.overviewRenders.clear();
  }

  private refreshOverview(revealCurrentPage = false): void {
    if (!this.overviewOpen) return;
    this.cancelOverviewWork();
    this.overviewListEl.empty();
    if (this.overviewTab === "outline") this.renderOutlineOverview();
    else if (this.overviewTab === "bookmarks") this.renderBookmarkOverview();
    else this.renderPageOverview(revealCurrentPage);
    this.updateCurrentPage();
  }

  private renderPageOverview(revealCurrentPage = false): void {
    const count = this.pageLayout?.pages.length ?? pageCountForHeight(this.paperWorldHeight);
    for (let page = 0; page < count; page++) {
      const item = this.overviewListEl.createEl("button", {
        cls: "inkedmark-document-overview-page",
      });
      item.dataset.pageIndex = String(page);
      item.setAttribute("aria-label", `跳转到第 ${page + 1} 页`);
      item.appendChild(this.createPagePreview(page));
      item.createSpan({ text: `${page + 1}` });
      item.addEventListener("click", () => this.jumpToPage(page));
    }
    if (revealCurrentPage) this.revealCurrentOverviewPage();
  }

  /** Keep the overview drawer anchored to the page the user was reading. */
  private revealCurrentOverviewPage(): void {
    const page = this.currentPageIndex();
    const item = this.overviewListEl.querySelector<HTMLElement>(`[data-page-index="${page}"]`);
    item?.scrollIntoView({ block: "center", inline: "nearest" });
  }

  private renderOutlineOverview(): void {
    const outline = this.pdfProvider?.outline ?? [];
    if (outline.length === 0) {
      this.overviewListEl.createDiv({
        cls: "inkedmark-document-overview-empty",
        text: this.pageLayout ? "此 PDF 没有可用的目录" : "标题跳转仅适用于带目录的 PDF",
      });
      return;
    }
    const append = (entries: typeof outline, depth: number): void => {
      for (const entry of entries) {
        const row = this.overviewListEl.createEl("button", {
          cls: "inkedmark-document-outline-row",
        });
        row.style.setProperty("--outline-depth", String(depth));
        row.createSpan({ cls: "inkedmark-document-outline-title", text: entry.title });
        row.createSpan({
          cls: "inkedmark-document-outline-page",
          text: entry.pageIndex === null ? "—" : `第${entry.pageIndex + 1} 页`,
        });
        row.disabled = entry.pageIndex === null;
        if (entry.pageIndex !== null) {
          row.dataset.pageIndex = String(entry.pageIndex);
          row.addEventListener("click", () => this.jumpToPage(entry.pageIndex ?? 0));
        }
        append(entry.children, depth + 1);
      }
    };
    append(outline, 0);
  }

  private renderBookmarkOverview(): void {
    const add = this.overviewListEl.createEl("button", {
      cls: "inkedmark-document-bookmark-add",
      text: "收藏当前页",
    });
    add.addEventListener("click", () => {
      const pageIndex = this.currentPageIndex();
      const existing = this.doc.pageBookmarks?.find((bookmark) => bookmark.pageIndex === pageIndex);
      if (!existing) {
        const id =
          typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `bookmark-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        (this.doc.pageBookmarks ??= []).push({ id, pageIndex, name: `第${pageIndex + 1} 页` });
        this.changed();
      }
      this.refreshOverview();
    });
    const count = this.pageLayout?.pages.length ?? pageCountForHeight(this.paperWorldHeight);
    const bookmarks = (this.doc.pageBookmarks ?? []).filter(
      (bookmark) => bookmark.pageIndex >= 0 && bookmark.pageIndex < count,
    );
    if (bookmarks.length === 0) {
      this.overviewListEl.createDiv({
        cls: "inkedmark-document-overview-empty",
        text: "还没有收藏页面",
      });
      return;
    }
    for (const bookmark of bookmarks) {
      const card = this.overviewListEl.createDiv({ cls: "inkedmark-document-bookmark" });
      card.dataset.pageIndex = String(bookmark.pageIndex);
      const preview = card.createEl("button", { cls: "inkedmark-document-bookmark-preview" });
      preview.setAttribute("aria-label", `跳转到 ${bookmark.name}`);
      preview.appendChild(this.createPagePreview(bookmark.pageIndex));
      preview.addEventListener("click", () => this.jumpToPage(bookmark.pageIndex));
      const editor = card.createDiv({ cls: "inkedmark-document-bookmark-editor" });
      const name = editor.createEl("input", { type: "text", value: bookmark.name });
      name.value = bookmark.name;
      name.maxLength = 120;
      name.setAttribute("aria-label", "收藏页面名称");
      name.addEventListener("input", () => {
        bookmark.name = name.value.slice(0, 120);
        preview.setAttribute("aria-label", `跳转到 ${bookmark.name}`);
        this.changed(false);
      });
      name.addEventListener("blur", () => {
        bookmark.name = name.value.trim() || `第${bookmark.pageIndex + 1} 页`;
        name.value = bookmark.name;
        this.changed(false);
      });
      name.addEventListener("keydown", (event) => event.stopPropagation());
      editor.createSpan({ text: `第${bookmark.pageIndex + 1} 页` });
      const remove = editor.createEl("button", { text: "删除" });
      remove.addEventListener("click", () => {
        this.doc.pageBookmarks = (this.doc.pageBookmarks ?? []).filter(
          (candidate) => candidate.id !== bookmark.id,
        );
        this.changed();
        this.refreshOverview();
      });
    }
  }

  private jumpToPage(page: number): void {
    const pageTop = this.pageLayout?.pages[page]?.y ?? page * DEFAULT_PAPER_HEIGHT;
    this.scrollEl.scrollTo({ top: pageTop * this.scale, behavior: "smooth" });
  }

  private createPagePreview(page: number): HTMLElement {
    const preview = document.createElement("div");
    preview.className = "inkedmark-document-page-preview";
    preview.dataset.pageIndex = String(page);
    preview.appendChild(this.createPageThumbnail(page));
    if (this.pageLayout && this.pdfProvider) this.observePdfThumbnail(preview, page);
    return preview;
  }

  private observePdfThumbnail(preview: HTMLElement, page: number): void {
    if (typeof IntersectionObserver === "undefined") {
      void this.renderPdfThumbnail(preview, page);
      return;
    }
    this.overviewObserver ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          this.overviewObserver?.unobserve(entry.target);
          const pageIndex = Number((entry.target as HTMLElement).dataset.pageIndex);
          if (Number.isInteger(pageIndex)) void this.renderPdfThumbnail(entry.target, pageIndex);
        }
      },
      { root: this.overviewListEl, rootMargin: "240px 0px" },
    );
    this.overviewObserver.observe(preview);
  }

  private async renderPdfThumbnail(target: Element, page: number): Promise<void> {
    const provider = this.pdfProvider;
    const geometry = this.pageLayout?.pages[page];
    if (!provider || !geometry || !target.isConnected) return;
    const abort = new AbortController();
    this.overviewRenders.set(target, abort);
    try {
      const scale = Math.min(0.4, 220 / geometry.width);
      const canvas = await provider.renderPage(page, scale, 1, abort.signal);
      if (abort.signal.aborted || !target.isConnected) return;
      canvas.className = "inkedmark-document-preview-pdf";
      target.prepend(canvas);
    } catch (error) {
      if (!abort.signal.aborted)
        console.error(`inklayer: thumbnail ${page + 1} failed`, error);
    } finally {
      if (this.overviewRenders.get(target) === abort) this.overviewRenders.delete(target);
    }
  }

  private createPageThumbnail(page: number): SVGSVGElement {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    const layoutPage = this.pageLayout?.pages[page];
    const pageTop = layoutPage?.y ?? page * DEFAULT_PAPER_HEIGHT;
    const pageLeft = layoutPage?.x ?? 0;
    const pageWidth = layoutPage?.width ?? this.paperWorldWidth;
    const pageHeight = layoutPage?.height ?? DEFAULT_PAPER_HEIGHT;
    // Keep every thumbnail in page-local coordinates. Relying on a large
    // document-space viewBox lets host/theme SVG overflow rules paint strokes
    // from one thumbnail over its neighbours.
    svg.setAttribute("viewBox", `0 0 ${pageWidth} ${pageHeight}`);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("overflow", "hidden");
    const background = document.createElementNS(ns, "rect");
    background.setAttribute("x", "0");
    background.setAttribute("y", "0");
    background.setAttribute("width", String(pageWidth));
    background.setAttribute("height", String(pageHeight));
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    background.setAttribute("fill", this.pageLayout ? "transparent" : pageColorCss(paper.color));
    svg.appendChild(background);
    for (const image of this.doc.images ?? []) {
      const bounds = imageBounds(image);
      if (
        bounds.maxY < pageTop ||
        bounds.minY > pageTop + pageHeight ||
        bounds.maxX < pageLeft ||
        bounds.minX > pageLeft + pageWidth
      )
        continue;
      const href = this.options.resolveImageSrc?.(image.path);
      if (!href) continue;
      const element = document.createElementNS(ns, "image");
      element.setAttribute("href", href);
      element.setAttribute("x", String(image.x - pageLeft));
      element.setAttribute("y", String(image.y - pageTop));
      element.setAttribute("width", String(image.width));
      element.setAttribute("height", String(image.height));
      element.setAttribute("preserveAspectRatio", "none");
      svg.appendChild(element);
    }
    for (const region of this.doc.regions) {
      for (const stroke of region.strokes) {
        const bounds = strokeBounds(stroke);
        if (
          !bounds ||
          bounds.maxY < pageTop ||
          bounds.minY > pageTop + pageHeight ||
          bounds.maxX < pageLeft ||
          bounds.minX > pageLeft + pageWidth
        )
          continue;
        const path = document.createElementNS(ns, "path");
        let data = "";
        for (let i = 0; i < stroke.pts.length; i += 3) {
          data += `${i === 0 ? "M" : "L"}${(stroke.pts[i] - pageLeft).toFixed(1)} ${(stroke.pts[i + 1] - pageTop).toFixed(1)} `;
        }
        path.setAttribute("d", data.trim());
        path.setAttribute("fill", "none");
        path.setAttribute(
          "stroke",
          resolveHighlighterColor(stroke.style?.color ?? stroke.color, stroke.tool),
        );
        path.setAttribute("stroke-width", String(stroke.style?.size ?? stroke.size));
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
        const storedOpacity = stroke.style?.opacity ?? 1;
        path.setAttribute(
          "opacity",
          String(
            stroke.tool === "highlighter"
              ? Math.min(storedOpacity, this.options.highlighterAlpha)
              : storedOpacity,
          ),
        );
        svg.appendChild(path);
      }
    }
    return svg;
  }

  /** Derive scroll/offset (world) from the live paper vs surface rects. */
  private syncViewport(): void {
    if (!this.renderer) return;
    const surf = this.surfaceEl.getBoundingClientRect();
    const paper = this.paperEl.getBoundingClientRect();
    this.offsetX = paper.left - surf.left;
    const scrollY = (surf.top - paper.top) / this.scale;
    this.viewport = { scrollY, scale: this.scale, width: this.paperWorldWidth };
    this.renderer.setViewport(this.viewport, this.offsetX);
    const paperTop = paper.top - surf.top;
    const visibleTop = Math.max(0, paperTop);
    const visibleBottom = Math.min(surf.height, paper.bottom - surf.top);
    this.paperBgEl.setCssStyles({
      display: !this.pageLayout && visibleBottom > visibleTop ? "block" : "none",
      left: `${this.offsetX}px`,
      top: `${visibleTop}px`,
      bottom: "auto",
      width: `${paper.width}px`,
      height: `${Math.max(0, visibleBottom - visibleTop)}px`,
    });
    const paperConfig = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    const metrics = pageTemplateScreenMetrics(paperConfig, this.scale, 0, paperTop - visibleTop);
    this.paperBgEl.setCssProps({
      "--inkedmark-paper-offset-x": `${metrics.offsetXPx}px`,
      "--inkedmark-paper-offset-y": `${metrics.offsetYPx}px`,
      "--inkedmark-paper-spacing": `${metrics.spacingPx}px`,
    });
    this.pagedBackground.update(this.pageLayout, {
      scrollY: this.viewport.scrollY,
      scale: this.scale,
      surfaceHeight: this.surfaceEl.clientHeight,
      offsetX: this.offsetX,
      dpr: Math.min(window.devicePixelRatio || 1, MAX_DPR),
    });
  }

  private onScroll(): void {
    this.syncViewport();
    this.renderImages();
    this.updateCurrentPage();
    this.scheduleDry();
  }

  /** Zoom about a client-space anchor, keeping the world point under it fixed. */
  private applyZoom(nextScale: number, anchorX: number, anchorY: number): void {
    this.fitToWidth = false;
    const before = this.toWorld(anchorX, anchorY);
    this.scale = clampScale(nextScale);
    // Pinch zoom does not alter document geometry; reuse the cached paper
    // height instead of scanning every stroke and point on each touch event.
    this.ensurePaperSize(false);
    this.syncViewport();
    const after = this.toWorld(anchorX, anchorY);
    const delta = anchorScrollDelta(before, after, this.scale);
    this.scrollEl.scrollLeft += delta.x;
    this.scrollEl.scrollTop += delta.y;
    this.syncViewport();
    this.renderDry();
    this.callbacks.onStatus?.();
  }

  private zoomBy(factor: number): void {
    const rect = this.surfaceEl.getBoundingClientRect();
    this.applyZoom(this.scale * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  private scheduleDry(): void {
    if (this.dryFrame) return;
    this.dryFrame = window.requestAnimationFrame(() => {
      this.dryFrame = 0;
      this.renderDry();
    });
  }

  private renderDry(): void {
    const movingSelection = this.selectMode === "move";
    // During a live selection move the dry layer is the stationary background;
    // selected paths are translated cheaply on the wet overlay.
    this.renderer?.renderDocument(
      this.doc,
      this.toolState.pressureEnabled,
      movingSelection ? this.selection : this.eraseIds,
      movingSelection ? null : this.selectionBounds(),
    );
    this.renderImages();
    if (movingSelection) this.scheduleSelectionOverlay();
    this.updateSelectionHandles();
  }

  private selectionBounds(): Bounds | null {
    if (this.selection.size === 0) return null;
    let acc: Bounds | null = null;
    for (const id of this.selection) {
      const stroke = this.strokeById.get(id);
      const image = this.imageById.get(id);
      const sticker = this.linkStickerById.get(id);
      const b = stroke
        ? strokeBounds(stroke)
        : image
          ? imageBounds(image)
          : sticker
            ? linkStickerBounds(sticker)
            : null;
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
    return acc;
  }

  private updateSelectionHandles(): void {
    const visible = this.toolState.tool === "select" && this.selection.size > 0;
    this.selectionHandleLayerEl.toggleClass("is-visible", visible);
    if (!visible) return;
    const bounds = this.selectionBounds();
    if (!bounds) return;
    const dx = this.selectMode === "move" ? this.moveDx : 0;
    const dy = this.selectMode === "move" ? this.moveDy : 0;
    const corners: Record<ResizeCorner, { x: number; y: number }> = {
      nw: { x: bounds.minX + dx, y: bounds.minY + dy },
      ne: { x: bounds.maxX + dx, y: bounds.minY + dy },
      se: { x: bounds.maxX + dx, y: bounds.maxY + dy },
      sw: { x: bounds.minX + dx, y: bounds.maxY + dy },
    };
    for (const handle of this.selectionHandles) {
      const corner = handle.dataset.corner as ResizeCorner;
      const point = corners[corner];
      handle.style.left = `${this.offsetX + point.x * this.scale}px`;
      handle.style.top = `${(point.y - this.viewport.scrollY) * this.scale}px`;
    }
  }

  /** The drawing tool for a produced stroke (eraser/select never produce one). */
  private strokeTool(): Tool {
    return this.toolState.tool === "highlighter" ? "highlighter" : "pen";
  }

  private currentStyle(): StrokeStyle {
    const pressure = {
      ...this.toolState.pressure,
      enabled: this.strokeTool() === "pen" && this.toolState.pressureEnabled,
    };
    return {
      version: 1,
      color: this.toolState.color,
      size: referenceThicknessToWorld(this.toolState.size, this.referenceFitScale),
      tool: this.strokeTool(),
      opacity: this.toolState.opacity,
      pressure,
      freehand: { ...this.toolState.freehand },
    };
  }

  startInputRecording(
    metadata: Omit<InputFixtureMetadata, "capturedAt"> & { capturedAt?: string },
  ): void {
    this.debugBeforeRecording = this.debug;
    this.setDebug(true);
    this.inputRecorder.start(metadata);
  }

  stopInputRecording(): InputFixture | null {
    const fixture = this.inputRecorder.stop();
    if (fixture) this.setDebug(this.debugBeforeRecording);
    return fixture;
  }

  get isInputRecording(): boolean {
    return this.inputRecorder.active;
  }

  private builderOpts(style: StrokeStyleSnapshotV1 = this.currentStyle()): StrokeBuilderOptions {
    return {
      minDistance: worldSampleDistance(MIN_SAMPLE_DISTANCE, this.scale),
      pressureEnabled: style.pressure.enabled,
      fallbackPressure: style.pressure.fallback ?? FALLBACK_PRESSURE,
      pressureConfig: style.pressure,
    };
  }

  // --- Input ----------------------------------------------------------------

  private toWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.paperEl.getBoundingClientRect();
    const scale = this.scale || 1;
    return { x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale };
  }

  private readonly onEraserPointerMove = (event: PointerEvent): void => {
    if (this.toolState.tool !== "eraser") {
      this.hideEraserCursor();
      return;
    }
    const rect = this.surfaceEl.getBoundingClientRect();
    const size = this.toolState.eraserSize;
    this.eraserCursorEl.setCssStyles({
      display: "block",
      left: `${event.clientX - rect.left}px`,
      top: `${event.clientY - rect.top}px`,
      width: `${size}px`,
      height: `${size}px`,
    });
  };

  private readonly hideEraserCursor = (): void => {
    this.eraserCursorEl.setCssStyles({ display: "none" });
  };

  /** Touch pointers are intentionally pan-only in PointerController; use the
   * synthesized click to make a tap on a sticker actionable without changing
   * the one-finger navigation contract. */
  private readonly onSurfaceLinkStickerClick = (event: MouseEvent): void => {
    if (this.toolState.tool !== "select" || event.defaultPrevented) return;
    if (performance.now() < this.suppressNextLinkStickerClickUntil) {
      this.suppressNextLinkStickerClickUntil = -Infinity;
      return;
    }
    const point = this.toWorld(event.clientX, event.clientY);
    const sticker = [...(this.doc.linkStickers ?? [])]
      .reverse()
      .find((candidate) => linkStickerHitByPoint(candidate, point.x, point.y));
    if (!sticker || performance.now() - this.lastLinkStickerActivationAt < 500) return;
    this.lastLinkStickerActivationAt = performance.now();
    this.selection = new Set([sticker.id]);
    this.emitSelectionState();
    this.renderDry();
    this.callbacks.onOpenMarkdownLink?.({ ...sticker.target });
  };

  /**
   * A selected sticker (including a just-created one) may be moved with one
   * finger. Unselected canvas space keeps the existing one-finger page pan.
   * This runs on the surface ancestor in capture phase, before PointerController
   * handles the same touch as a generic pan.
   */
  private readonly onTouchSelectionPointerDown = (event: PointerEvent): void => {
    if (event.pointerType !== "touch") {
      if (this.touchSelectionMove) this.cancelTouchSelectionMove();
      return;
    }
    if (this.touchSelectionMove && event.pointerId !== this.touchSelectionMove.pointerId) {
      // A second finger cancels object dragging and is free to start pinch/zoom.
      this.cancelTouchSelectionMove();
      return;
    }
    if (!event.isPrimary || this.toolState.tool !== "select" || this.selectMode !== "none") return;
    if (event.target instanceof Element && event.target.closest(".inkedmark-selection-handle")) {
      return;
    }
    if (this.callbacks.isLocked?.()) return;
    const point = this.toWorld(event.clientX, event.clientY);
    const bounds = this.selectionBounds();
    if (!bounds || !pointInBounds(point.x, point.y, padBounds(bounds, 8))) return;
    this.callbacks.onInputStart?.();
    this.touchSelectionMove = {
      pointerId: event.pointerId,
      start: point,
      moved: false,
    };
    this.selectMode = "move";
    this.moveLast = point;
    this.moveDx = 0;
    this.moveDy = 0;
    this.linkTapCandidateId = null;
    this.movePreviewBounds = bounds;
    this.movePreviewStrokes = this.selectedStrokes();
    this.scrollEl.setPointerCapture(event.pointerId);
    this.renderDry();
    this.renderSelectionOverlay();
  };

  private readonly onTouchSelectionPointerMove = (event: PointerEvent): void => {
    const session = this.touchSelectionMove;
    if (!session || event.pointerId !== session.pointerId) return;
    event.preventDefault();
    const point = this.toWorld(event.clientX, event.clientY);
    if (Math.hypot(point.x - session.start.x, point.y - session.start.y) > 4 / (this.scale || 1)) {
      session.moved = true;
    }
    this.selectMove([point]);
  };

  private readonly onTouchSelectionPointerUp = (event: PointerEvent): void => {
    const session = this.touchSelectionMove;
    if (!session || event.pointerId !== session.pointerId) return;
    const moved = session.moved || this.moveDx !== 0 || this.moveDy !== 0;
    if (moved) {
      event.preventDefault();
      this.suppressNextLinkStickerClickUntil = performance.now() + 500;
    }
    this.selectEnd(this.toWorld(event.clientX, event.clientY));
    this.touchSelectionMove = null;
  };

  private readonly onTouchSelectionPointerCancel = (event: PointerEvent): void => {
    const session = this.touchSelectionMove;
    if (!session || event.pointerId !== session.pointerId) return;
    event.preventDefault();
    this.cancelTouchSelectionMove();
  };

  private cancelTouchSelectionMove(): void {
    if (!this.touchSelectionMove) return;
    this.touchSelectionMove = null;
    this.selectCancel();
  }

  private readonly pointerCallbacks: PointerControllerCallbacks = {
    onStart: (sample) => {
      if (this.callbacks.isLocked?.()) return;
      this.callbacks.onInputStart?.();
      // Every drawing interaction can reuse a wet overlay. Cancel a pending
      // pen-up handoff before branching so its delayed hide/reset cannot erase
      // a just-started marquee or selection-move preview.
      this.renderer?.beginWetStroke();
      if (this.toolState.tool === "eraser") {
        this.eraseIds = new Set();
        this.eraseLast = null;
        this.eraseToward(sample);
        return;
      }
      if (this.toolState.tool === "select") {
        this.selectStart(sample);
        return;
      }
      this.activeStrokeStyle = this.currentStyle();
      this.activeStrokeReferenceScreenWidth = this.toolState.size;
      this.builder = new StrokeBuilder(this.builderOpts(this.activeStrokeStyle));
      this.builder.add(sample);
      this.recentActualSamples = [sample];
      this.pendingPredicted = [];
      // Dots and very short Chinese components can otherwise exist entirely
      // between two display callbacks and appear only at pen-up.
      if (this.options.wetPreviewScheduling === "hybrid") this.renderWetNow();
      else this.scheduleWet();
    },
    onMove: (coalesced, _predicted) => {
      if (this.toolState.tool === "eraser") {
        for (const sample of coalesced) this.eraseToward(sample);
        return;
      }
      if (this.toolState.tool === "select") {
        this.selectMove(coalesced);
        return;
      }
      if (!this.builder) return;
      // Retain every coalesced sample immediately (cheap), but defer the
      // expensive outline draw to one rAF per frame — drawing more often than
      // the display refreshes is wasted work that starves incoming events.
      for (const sample of coalesced) {
        this.builder.add(sample);
        this.recentActualSamples.push(sample);
      }
      if (this.recentActualSamples.length > 12) {
        this.recentActualSamples.splice(0, this.recentActualSamples.length - 12);
      }
      this.pendingPredicted = _predicted;
      if (
        coalesced.length > 0 &&
        shouldRenderWetImmediately(this.builder.length, this.options.wetPreviewScheduling)
      ) {
        this.renderWetNow();
      } else this.scheduleWet();
    },
    onEnd: (sample) => {
      if (this.toolState.tool === "eraser") {
        this.eraseToward(sample);
        this.eraseCommit();
        return;
      }
      if (this.toolState.tool === "select") {
        this.selectEnd(sample);
        return;
      }
      this.finishStroke(sample);
    },
    onCancel: () => {
      if (this.toolState.tool === "eraser") {
        this.eraseIds = new Set();
        this.eraseLast = null;
        this.renderDry();
        return;
      }
      if (this.toolState.tool === "select") {
        this.selectCancel();
        return;
      }
      // Salvage rather than discard: iOS can fire pointercancel on a normal pen
      // lift (e.g. when the surface briefly interprets the drag as a scroll), so
      // dropping the stroke here would make just-drawn ink vanish.
      this.finishStroke(null);
    },
    onPan: (deltaY) => {
      // A selected object can claim the first finger; ordinary empty-space touch
      // remains the existing vertical page pan.
      if (this.touchSelectionMove) return;
      // Native touch-scroll is disabled (touch-action: none); drive it manually.
      // Setting scrollTop fires a scroll event -> onScroll() -> dry redraw.
      this.scrollEl.scrollTop += deltaY;
    },
    onPinch: (info) => this.queuePinch(info),
    onDebug: (record) => this.onDebug(record),
  };

  // --- Diagnostic HUD -------------------------------------------------------

  private onDebug(record: PointerDebugRecord): void {
    this.inputRecorder.record(record);
    if (!this.debug) return;
    this.hudPointerType = record.pointerType;
    this.hudPressure = record.pressure;
    this.hudPointerId = record.pointerId;
    this.hudButtons = record.sample.buttons;
    this.hudX = record.sample.x;
    this.hudY = record.sample.y;
    this.hudTimeStamp = record.timeStamp;
    this.hudTiltX = record.sample.tiltX;
    this.hudTiltY = record.sample.tiltY;
    this.hudTwist = record.sample.twist;
    this.hudEventType = record.eventSource ?? record.type;
    this.hudPredicted += record.predictedSamples.length;
    this.hudCoalescedApi ||= record.coalescedApiAvailable;
    this.hudPredictedApi ||= record.predictedApiAvailable;

    switch (record.type) {
      case "down":
        this.hudSumDown += 1;
        this.hudMoves = 0;
        this.hudPts = 0;
        this.hudMaxGap = 0;
        this.hudMaxP = 0;
        this.hudLastMoveT = record.timeStamp;
        this.pushHud("dn");
        break;
      case "move": {
        this.hudMoves += 1;
        if (record.eventSource === "pointerrawupdate") this.hudRawMoves += 1;
        else this.hudPointerMoves += 1;
        this.hudPts += record.coalesced;
        if (record.pressure > this.hudMaxP) this.hudMaxP = record.pressure;
        const gap = record.timeStamp - this.hudLastMoveT;
        if (gap > this.hudMaxGap) this.hudMaxGap = gap;
        if (gap >= 0) {
          if (gap > 32) this.hudLongGaps += 1;
        }
        this.hudLastMoveT = record.timeStamp;
        const last = this.hudLog[this.hudLog.length - 1];
        if (last && last.k === "m") last.n += 1;
        else this.pushHud("m");
        break;
      }
      case "up":
        this.hudSumUp += 1;
        this.pushHud("up");
        break;
      case "cancel":
        this.hudSumCancel += 1;
        this.pushHud("cx");
        break;
    }
    const committed =
      record.type === "move"
        ? (record.committedSamples ??
          normalizePointerMove(record.sample, record.coalescedSamples, record.predictedSamples)
            .committed)
        : record.type === "cancel"
          ? []
          : [record.sample];
    for (const sample of committed) {
      this.hudSampleCount += 1;
      this.hudPressureMin = Math.min(this.hudPressureMin, sample.pressure);
      this.hudPressureSum += sample.pressure;
      this.hudPressureSumSquares += sample.pressure * sample.pressure;
      if (sample.pressure > this.hudMaxP) this.hudMaxP = sample.pressure;
    }
    this.scheduleHud();
  }

  private pushHud(k: string): void {
    this.hudLog.push({ k, n: 1 });
    if (this.hudLog.length > 30) this.hudLog.shift();
  }

  private scheduleHud(): void {
    if (this.hudTimer) return;
    // Four updates per second keep the overlay useful without competing with
    // wet-ink rendering for every animation frame.
    this.hudTimer = window.setTimeout(() => {
      this.hudTimer = 0;
      this.renderHud();
    }, 250);
  }

  private renderHud(): void {
    if (!this.debug) return;
    const seq = this.hudLog.map((t) => (t.k === "m" ? `m·${t.n}` : t.k)).join(" ");
    const pressureMin = this.hudSampleCount ? this.hudPressureMin : 0;
    const pressureMean = this.hudSampleCount ? this.hudPressureSum / this.hudSampleCount : 0;
    const pressureVariance = this.hudSampleCount
      ? Math.max(0, this.hudPressureSumSquares / this.hudSampleCount - pressureMean ** 2)
      : 0;
    this.hudEl.setText(
      `${seq}\n` +
        `${this.hudEventType || "-"} ${this.hudPointerType || "-"} id=${this.hudPointerId} buttons=${this.hudButtons} x/y=${this.hudX.toFixed(1)}/${this.hudY.toFixed(1)} t=${this.hudTimeStamp.toFixed(1)}\n` +
        `p=${this.hudPressure.toFixed(2)} tilt=${this.hudTiltX.toFixed(0)}/${this.hudTiltY.toFixed(0)} twist=${this.hudTwist.toFixed(0)} · n=${this.hudSampleCount} min/max/mean/var=${pressureMin.toFixed(2)}/${this.hudMaxP.toFixed(2)}/${pressureMean.toFixed(2)}/${pressureVariance.toFixed(4)}\n` +
        `gap max=${this.hudMaxGap.toFixed(1)}ms long=${this.hudLongGaps} · full percentiles are calculated after export\n` +
        `Σ dn=${this.hudSumDown} mv=${this.hudMoves} raw/move=${this.hudRawMoves}/${this.hudPointerMoves} up=${this.hudSumUp} cx=${this.hudSumCancel} coal=${this.hudPts} pred=${this.hudPredicted} commit=${strokeCount(this.doc)} · API coal/pred=${this.hudCoalescedApi ? "yes" : "no"}/${this.hudPredictedApi ? "yes" : "no"}`,
    );
  }

  // --- Strokes --------------------------------------------------------------

  private visibleWetGeometry(style: StrokeStyle): number[] {
    if (!this.builder) return [];
    const pressureOptions = this.builderOpts(style);
    return visibleWetPoints(this.builder.points(), this.pendingPredicted, {
      enabled: this.options.predictedInk,
      maxDistanceWorld: this.options.predictionDistancePx / (this.scale || 1),
      actualSamples: this.recentActualSamples,
      mapPressure: (pressure) => mapPressure(pressure, pressureOptions),
    });
  }

  private renderWetNow(): void {
    if (!this.builder) return;
    const style = this.activeStrokeStyle ?? this.currentStyle();
    const referenceScreenWidth =
      this.activeStrokeReferenceScreenWidth ?? style.size * this.referenceFitScale;
    this.renderer?.renderWet(
      this.visibleWetGeometry(style),
      style,
      this.builder.length,
      referenceScreenWidth,
    );
  }

  private scheduleWet(): void {
    if (this.wetFrame || !this.builder) return;
    this.wetFrame = window.requestAnimationFrame(() => {
      this.wetFrame = 0;
      if (!this.builder) return;
      const style = this.activeStrokeStyle ?? this.currentStyle();
      const referenceScreenWidth =
        this.activeStrokeReferenceScreenWidth ?? style.size * this.referenceFitScale;
      this.renderer?.renderWet(
        this.visibleWetGeometry(style),
        style,
        this.builder.length,
        referenceScreenWidth,
      );
    });
  }

  private finishStroke(final: PointerSample | null): void {
    if (this.wetFrame) {
      window.cancelAnimationFrame(this.wetFrame);
      this.wetFrame = 0;
    }
    const builder = this.builder;
    const style = this.activeStrokeStyle ?? this.currentStyle();
    const referenceScreenWidth =
      this.activeStrokeReferenceScreenWidth ?? style.size * this.referenceFitScale;
    this.builder = null;
    this.activeStrokeStyle = null;
    this.activeStrokeReferenceScreenWidth = null;
    this.pendingPredicted = [];
    this.recentActualSamples = [];
    if (!builder) {
      this.renderer?.clearWet();
      return;
    }

    if (final) builder.addFinal(final);
    // A single retained point is a valid dot; only drop truly empty strokes.
    if (builder.length < 1) {
      this.renderer?.clearWet();
      return;
    }

    const stroke: Stroke = {
      id: `s${++this.strokeSeq}`,
      color: style.color,
      size: style.size,
      tool: style.tool,
      pts: builder.points(),
      style: cloneStrokeStyle(style),
    };
    // Record via the command stack (applies the add), then paint just this
    // stroke incrementally rather than re-outlining the whole document.
    this.history.push(this.doc, new AddStroke(stroke));
    this.index.insert(stroke);
    this.strokeById.set(stroke.id, stroke);

    this.growPaperForStroke(stroke);
    // Paint the permanent copy first, then remove the temporary wet copy.
    // Clearing wet ink before the dry draw can expose one empty compositor
    // frame on the tablet, perceived as a fixed blink after every pen-up.
    this.renderer?.commitWetStroke(stroke, style.pressure.enabled, referenceScreenWidth);
    const paper = ensureDocumentPaper(
      this.doc,
      this.options.pageTemplate,
      this.options.pageTemplateSpacing,
      this.options.pageColor,
    );
    if (paper.template !== "plain" && !paper.locked) {
      paper.locked = true;
      this.callbacks.onPageTemplateStateChange?.({ ...paper });
    }
    this.changed();
  }

  // --- Eraser ---------------------------------------------------------------

  /** Add any strokes under the eraser to the pending set and preview-hide them. */
  private eraseAt(sample: { x: number; y: number }): void {
    const radius = this.toolState.eraserSize / 2 / (this.viewport.scale || 1);
    let changed = false;
    for (const id of this.index.queryPoint(sample.x, sample.y, radius)) {
      if (this.eraseIds.has(id)) continue;
      const stroke = this.strokeById.get(id);
      if (stroke && strokeHitByPoint(stroke, sample.x, sample.y, radius)) {
        this.eraseIds.add(id);
        changed = true;
      }
    }
    if (changed) this.scheduleDry();
  }

  /** Sweep between delivered samples so a fast eraser cannot jump over a stroke. */
  private eraseToward(sample: { x: number; y: number }): void {
    const previous = this.eraseLast;
    const radius = this.toolState.eraserSize / 2 / (this.viewport.scale || 1);
    if (!previous) {
      this.eraseAt(sample);
      this.eraseLast = { x: sample.x, y: sample.y };
      return;
    }
    const distance = Math.hypot(sample.x - previous.x, sample.y - previous.y);
    const steps = Math.max(1, Math.ceil(distance / Math.max(1, radius * 0.75)));
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      this.eraseAt({
        x: previous.x + (sample.x - previous.x) * t,
        y: previous.y + (sample.y - previous.y) * t,
      });
    }
    this.eraseLast = { x: sample.x, y: sample.y };
  }

  /** Commit the erase gesture as a single undoable RemoveStrokes command. */
  private eraseCommit(): void {
    const ids = this.eraseIds;
    this.eraseIds = new Set();
    this.eraseLast = null;
    if (ids.size === 0) return;
    this.history.push(this.doc, new RemoveStrokes(ids));
    for (const id of ids) {
      this.index.remove(id);
      this.strokeById.delete(id);
    }
    this.renderer?.invalidatePageCache();
    this.renderDry();
    this.changed();
  }

  // --- Selection / move -----------------------------------------------------

  private startSelectionResize(event: PointerEvent, cornerName: ResizeCorner): void {
    if (event.button !== 0 || this.callbacks.isLocked?.()) return;
    const bounds = this.selectionBounds();
    if (!bounds || this.selection.size === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const corners: Record<ResizeCorner, { x: number; y: number }> = {
      nw: { x: bounds.minX, y: bounds.minY },
      ne: { x: bounds.maxX, y: bounds.minY },
      se: { x: bounds.maxX, y: bounds.maxY },
      sw: { x: bounds.minX, y: bounds.maxY },
    };
    const opposites: Record<ResizeCorner, ResizeCorner> = {
      nw: "se",
      ne: "sw",
      se: "nw",
      sw: "ne",
    };
    this.callbacks.onInputStart?.();
    this.selectionResize = {
      pointerId: event.pointerId,
      anchor: corners[opposites[cornerName]],
      corner: corners[cornerName],
      beforeStrokes: this.selectedStrokes().map(cloneSelectionStroke),
      beforeImages: this.selectedImages().map(cloneSelectionImage),
      beforeStickers: this.selectedLinkStickers().map(cloneSelectionLinkSticker),
      factor: 1,
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  private moveSelectionResize(event: PointerEvent): void {
    const session = this.selectionResize;
    if (!session || session.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    this.selectionResizePoint = this.toWorld(event.clientX, event.clientY);
    if (this.selectionResizeFrame) return;
    this.selectionResizeFrame = window.requestAnimationFrame(() => {
      this.selectionResizeFrame = 0;
      const point = this.selectionResizePoint;
      this.selectionResizePoint = null;
      if (point) this.applySelectionResizePreview(point);
    });
  }

  private applySelectionResizePreview(point: { x: number; y: number }): void {
    const session = this.selectionResize;
    if (!session) return;
    const factor = selectionScaleFromCorner(session.anchor, session.corner, point);
    session.factor = factor;
    const strokes = session.beforeStrokes.map((stroke) => {
      const scaled = cloneSelectionStroke(stroke);
      for (let index = 0; index < scaled.pts.length; index += 3) {
        scaled.pts[index] = session.anchor.x + (scaled.pts[index] - session.anchor.x) * factor;
        scaled.pts[index + 1] =
          session.anchor.y + (scaled.pts[index + 1] - session.anchor.y) * factor;
      }
      scaled.size = Math.min(128, Math.max(0.05, scaled.size * factor));
      if (scaled.style) scaled.style.size = scaled.size;
      return scaled;
    });
    const images = session.beforeImages.map((image) => ({
      ...image,
      x: session.anchor.x + (image.x - session.anchor.x) * factor,
      y: session.anchor.y + (image.y - session.anchor.y) * factor,
      width: Math.max(1, image.width * factor),
      height: Math.max(1, image.height * factor),
    }));
    const stickers = session.beforeStickers.map((sticker) => ({
      ...cloneSelectionLinkSticker(sticker),
      x: session.anchor.x + (sticker.x - session.anchor.x) * factor,
      y: session.anchor.y + (sticker.y - session.anchor.y) * factor,
      width: Math.max(LINK_STICKER_MIN_WIDTH, sticker.width * factor),
      height: Math.max(LINK_STICKER_MIN_HEIGHT, sticker.height * factor),
    }));
    this.replaceSelectionSnapshots(strokes, images, stickers);
    this.renderer?.invalidateStrokeCache();
    this.renderDry();
  }

  private replaceSelectionSnapshots(
    strokes: readonly Stroke[],
    images: readonly CanvasImage[],
    stickers: readonly LinkStickerV1[],
  ): void {
    for (const snapshot of strokes) {
      const target = this.strokeById.get(snapshot.id);
      if (!target) continue;
      const clone = cloneSelectionStroke(snapshot);
      Object.assign(target, clone);
      target.pts = clone.pts;
      target.style = clone.style;
    }
    for (const snapshot of images) {
      const target = this.imageById.get(snapshot.id);
      if (target) Object.assign(target, snapshot);
    }
    for (const snapshot of stickers) {
      const target = this.linkStickerById.get(snapshot.id);
      if (target) Object.assign(target, cloneSelectionLinkSticker(snapshot));
    }
  }

  private endSelectionResize(event: PointerEvent): void {
    const session = this.selectionResize;
    if (!session || session.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.selectionResizeFrame) {
      window.cancelAnimationFrame(this.selectionResizeFrame);
      this.selectionResizeFrame = 0;
    }
    this.selectionResizePoint = null;
    this.applySelectionResizePreview(this.toWorld(event.clientX, event.clientY));
    const afterStrokes = this.selectedStrokes().map(cloneSelectionStroke);
    const afterImages = this.selectedImages().map(cloneSelectionImage);
    const afterStickers = this.selectedLinkStickers().map(cloneSelectionLinkSticker);
    this.replaceSelectionSnapshots(
      session.beforeStrokes,
      session.beforeImages,
      session.beforeStickers,
    );
    this.selectionResize = null;
    const commands = [];
    if (Math.abs(session.factor - 1) > 0.0001) {
      if (session.beforeStrokes.length > 0) {
        commands.push(new ReplaceStrokes(session.beforeStrokes, afterStrokes, "Resize selection"));
      }
      if (session.beforeImages.length > 0) {
        commands.push(new ReplaceImages(session.beforeImages, afterImages, "Resize selection"));
      }
      if (session.beforeStickers.length > 0) {
        commands.push(
          new ReplaceLinkStickers(session.beforeStickers, afterStickers, "Resize selection"),
        );
      }
    }
    if (commands.length > 0) {
      this.history.push(this.doc, new CompositeCommand(commands, "Resize selection"));
      this.changed();
    }
    this.rebuildIndex();
    this.ensurePaperSize();
    this.renderDry();
  }

  private cancelSelectionResize(): void {
    const session = this.selectionResize;
    if (!session) return;
    if (this.selectionResizeFrame) window.cancelAnimationFrame(this.selectionResizeFrame);
    this.selectionResizeFrame = 0;
    this.selectionResizePoint = null;
    this.replaceSelectionSnapshots(
      session.beforeStrokes,
      session.beforeImages,
      session.beforeStickers,
    );
    this.selectionResize = null;
    this.rebuildIndex();
    this.renderDry();
  }

  private selectStart(sample: { x: number; y: number }): void {
    const bounds = this.selectionBounds();
    // Grab-to-move only when pressing inside the current selection box (padded).
    if (bounds && pointInBounds(sample.x, sample.y, padBounds(bounds, 8))) {
      const selectedSticker =
        this.selection.size === 1 ? this.linkStickerById.get([...this.selection][0]) : undefined;
      this.linkTapCandidateId =
        selectedSticker && linkStickerHitByPoint(selectedSticker, sample.x, sample.y)
          ? selectedSticker.id
          : null;
      this.selectMode = "move";
      this.moveLast = { x: sample.x, y: sample.y };
      this.moveDx = 0;
      this.moveDy = 0;
      this.movePreviewBounds = bounds;
      this.movePreviewStrokes = this.selectedStrokes();
      this.renderDry();
      this.renderSelectionOverlay();
      return;
    }
    const stickerHit = [...(this.doc.linkStickers ?? [])]
      .reverse()
      .find((sticker) => linkStickerHitByPoint(sticker, sample.x, sample.y));
    if (stickerHit) {
      this.selection = new Set([stickerHit.id]);
      this.emitSelectionState();
      this.linkTapCandidateId = stickerHit.id;
      this.selectMode = "move";
      this.moveLast = { x: sample.x, y: sample.y };
      this.moveDx = 0;
      this.moveDy = 0;
      this.movePreviewBounds = linkStickerBounds(stickerHit);
      this.movePreviewStrokes = [];
      this.renderDry();
      this.renderSelectionOverlay();
      return;
    }
    const imageHit = [...(this.doc.images ?? [])]
      .reverse()
      .find((image) => imageHitByPoint(image, sample.x, sample.y));
    if (imageHit) {
      this.selection = new Set([imageHit.id]);
      this.emitSelectionState();
      this.selectMode = "move";
      this.moveLast = { x: sample.x, y: sample.y };
      this.moveDx = 0;
      this.moveDy = 0;
      this.movePreviewBounds = imageBounds(imageHit);
      this.movePreviewStrokes = [];
      this.renderDry();
      this.renderSelectionOverlay();
      return;
    }
    this.linkTapCandidateId = null;
    this.selectMode = "marquee";
    this.selection = new Set();
    this.marqueeOrigin = { x: sample.x, y: sample.y };
    this.marquee = rectFromCorners(sample.x, sample.y, sample.x, sample.y);
    this.marqueePath = [{ x: sample.x, y: sample.y }];
    this.emitSelectionState();
    this.renderDry();
    this.renderSelectionOverlay();
  }

  private selectMove(samples: readonly { x: number; y: number }[]): void {
    const sample = samples[samples.length - 1];
    if (!sample) return;
    if (this.selectMode === "marquee" && this.marqueeOrigin) {
      if (this.selectionShape === "freehand") {
        for (const point of samples) this.appendLassoPoint(point);
      } else {
        this.marquee = selectionBoundsFromCorners(this.marqueeOrigin, sample, this.selectionShape);
      }
      this.scheduleSelectionOverlay();
      return;
    }
    if (this.selectMode === "move" && this.moveLast) {
      const dx = sample.x - this.moveLast.x;
      const dy = sample.y - this.moveLast.y;
      this.moveDx += dx;
      this.moveDy += dy;
      if (Math.hypot(this.moveDx, this.moveDy) > 4 / (this.scale || 1)) {
        this.linkTapCandidateId = null;
      }
      this.moveLast = { x: sample.x, y: sample.y };
      this.scheduleSelectionOverlay();
    }
  }

  private selectEnd(sample?: { x: number; y: number }): void {
    this.cancelSelectionOverlayFrame();
    if (this.selectMode === "marquee") {
      if (this.selectionShape === "freehand") {
        if (sample) this.appendLassoPoint(sample, true);
        this.applyFreehandSelection(this.marqueePath);
      } else if (this.marquee) {
        this.applyMarqueeSelection(this.marquee);
      }
      this.marquee = null;
      this.marqueeOrigin = null;
      this.marqueePath = [];
      this.selectMode = "none";
      this.renderer?.clearWet();
      this.renderDry();
      return;
    }
    if (this.selectMode === "move") {
      const dx = this.moveDx;
      const dy = this.moveDy;
      const activateId = this.linkTapCandidateId;
      this.linkTapCandidateId = null;
      this.selectMode = "none";
      this.moveLast = null;
      this.renderer?.clearWet();
      if (activateId) {
        const sticker = this.linkStickerById.get(activateId);
        if (sticker) {
          this.lastLinkStickerActivationAt = performance.now();
          this.callbacks.onOpenMarkdownLink?.({ ...sticker.target });
        }
      } else if (dx !== 0 || dy !== 0) {
        // Live movement only translated cached paths on the wet overlay. Mutate
        // document samples once, here, so dense pointer streams stay O(1)/frame.
        this.history.push(this.doc, new MoveCanvasObjects(this.selection, dx, dy));
        this.rebuildIndex();
        this.ensurePaperSize();
        this.changed();
      }
      this.movePreviewBounds = null;
      this.movePreviewStrokes = [];
      this.moveDx = this.moveDy = 0;
      this.renderDry();
    }
  }

  private selectCancel(): void {
    this.cancelSelectionOverlayFrame();
    this.selectMode = "none";
    this.marquee = null;
    this.marqueeOrigin = null;
    this.marqueePath = [];
    this.moveLast = null;
    this.movePreviewBounds = null;
    this.movePreviewStrokes = [];
    this.linkTapCandidateId = null;
    this.moveDx = this.moveDy = 0;
    this.renderer?.clearWet();
    this.renderDry();
  }

  private appendLassoPoint(point: { x: number; y: number }, force = false): void {
    const previous = this.marqueePath[this.marqueePath.length - 1];
    const minimumDistance = Math.max(0.75, 2 / (this.viewport.scale || 1));
    if (
      !force &&
      previous &&
      Math.hypot(point.x - previous.x, point.y - previous.y) < minimumDistance
    ) {
      return;
    }
    this.marqueePath.push({ x: point.x, y: point.y });
  }

  private scheduleSelectionOverlay(): void {
    if (this.selectionFrame) return;
    this.selectionFrame = window.requestAnimationFrame(() => {
      this.selectionFrame = 0;
      this.renderSelectionOverlay();
    });
  }

  private cancelSelectionOverlayFrame(): void {
    if (!this.selectionFrame) return;
    window.cancelAnimationFrame(this.selectionFrame);
    this.selectionFrame = 0;
  }

  private renderSelectionOverlay(): void {
    if (this.selectMode === "move" && this.movePreviewBounds) {
      this.renderImages();
      this.renderer?.renderSelectionPreview(
        this.movePreviewStrokes,
        this.toolState.pressureEnabled,
        this.movePreviewBounds,
        this.moveDx,
        this.moveDy,
      );
      return;
    }
    if (this.selectMode !== "marquee") return;
    if (this.selectionShape === "freehand") {
      this.renderer?.renderLasso(this.marqueePath);
    } else if (this.marquee) {
      this.renderer?.renderMarquee(this.marquee);
    }
  }

  private selectedStrokes(): Stroke[] {
    const strokes: Stroke[] = [];
    for (const id of this.selection) {
      const stroke = this.strokeById.get(id);
      if (stroke) strokes.push(stroke);
    }
    return strokes;
  }

  private selectedImages(): CanvasImage[] {
    const images: CanvasImage[] = [];
    for (const id of this.selection) {
      const image = this.imageById.get(id);
      if (image) images.push(image);
    }
    return images;
  }

  private selectedLinkStickers(): LinkStickerV1[] {
    const stickers: LinkStickerV1[] = [];
    for (const id of this.selection) {
      const sticker = this.linkStickerById.get(id);
      if (sticker) stickers.push(sticker);
    }
    return stickers;
  }

  private applyMarqueeSelection(rect: Bounds): void {
    this.selection = new Set();
    for (const id of this.index.queryBounds(rect)) {
      const stroke = this.strokeById.get(id);
      if (stroke && strokeIntersectsRect(stroke, rect)) this.selection.add(id);
    }
    for (const image of this.doc.images ?? []) {
      if (imageCenterInRect(image, rect)) this.selection.add(image.id);
    }
    for (const sticker of this.doc.linkStickers ?? []) {
      const bounds = linkStickerBounds(sticker);
      const centerX = (bounds.minX + bounds.maxX) / 2;
      const centerY = (bounds.minY + bounds.maxY) / 2;
      if (pointInBounds(centerX, centerY, rect)) this.selection.add(sticker.id);
    }
    this.emitSelectionState();
  }

  private applyFreehandSelection(path: readonly { x: number; y: number }[]): void {
    this.selection = new Set();
    const bounds = polygonBounds(path);
    if (!bounds || path.length < 3) {
      this.emitSelectionState();
      return;
    }
    for (const id of this.index.queryBounds(bounds)) {
      const stroke = this.strokeById.get(id);
      if (stroke && strokeIntersectsPolygon(stroke, path, bounds)) this.selection.add(id);
    }
    for (const image of this.doc.images ?? []) {
      if (imageCenterInPolygon(image, path)) this.selection.add(image.id);
    }
    for (const sticker of this.doc.linkStickers ?? []) {
      const bounds = linkStickerBounds(sticker);
      const center = {
        x: (bounds.minX + bounds.maxX) / 2,
        y: (bounds.minY + bounds.maxY) / 2,
      };
      if (pointInPolygon(center.x, center.y, path)) this.selection.add(sticker.id);
    }
    this.emitSelectionState();
  }

  private deleteSelection(): void {
    if (this.selection.size === 0) return;
    const ids = this.selection;
    this.selection = new Set();
    this.history.push(this.doc, new RemoveCanvasObjects(ids, "Delete selection"));
    for (const id of ids) {
      this.index.remove(id);
      this.strokeById.delete(id);
      this.imageById.delete(id);
      this.linkStickerById.delete(id);
    }
    this.syncImageElements();
    this.syncLinkStickerElements();
    this.renderer?.invalidatePageCache();
    this.renderDry();
    this.emitSelectionState();
    this.changed();
  }

  private clearSelection(): void {
    if (this.selection.size === 0) return;
    this.selection = new Set();
    this.renderDry();
    this.emitSelectionState();
  }

  private editSelection(label: string, edit: (stroke: Stroke) => void): boolean {
    if (this.selection.size === 0) return false;
    const before: Stroke[] = [];
    const after: Stroke[] = [];
    for (const id of this.selection) {
      const stroke = this.strokeById.get(id);
      if (!stroke) continue;
      const original = cloneSelectionStroke(stroke);
      const edited = cloneSelectionStroke(stroke);
      edit(edited);
      before.push(original);
      after.push(edited);
    }
    if (before.length === 0) return false;
    this.history.push(this.doc, new ReplaceStrokes(before, after, label));
    this.rebuildIndex();
    this.ensurePaperSize();
    this.renderDry();
    this.changed();
    return true;
  }

  private emitSelectionState(): void {
    this.callbacks.onSelectionChange?.(this.selection.size, this.selectionShape);
  }

  private queuePinch(info: PinchUpdate): void {
    this.pendingPinch = mergePinchUpdates(this.pendingPinch, info);
    if (this.pinchFrame) return;
    this.pinchFrame = window.requestAnimationFrame(() => {
      this.pinchFrame = 0;
      const pending = this.pendingPinch;
      this.pendingPinch = null;
      if (!pending) return;
      this.scrollEl.scrollLeft -= pending.dxCss;
      this.scrollEl.scrollTop -= pending.dyCss;
      this.applyZoom(this.scale * pending.scaleFactor, pending.centerX, pending.centerY);
    });
  }

  // --- History --------------------------------------------------------------

  undo(): void {
    if (!this.history.undo(this.doc)) return;
    this.rebuildIndex();
    this.renderDry();
    this.changed();
  }

  redo(): void {
    if (!this.history.redo(this.doc)) return;
    this.rebuildIndex();
    this.renderDry();
    this.changed();
  }

  /** Remove all canvas objects (one undoable step). Returns false when already empty. */
  clearStrokes(): boolean {
    if (!hasCanvasObjects(this.doc)) return false;
    this.history.push(this.doc, new ClearRegion());
    this.index.clear();
    this.strokeById.clear();
    this.imageById.clear();
    this.linkStickerById.clear();
    this.syncImageElements();
    this.syncLinkStickerElements();
    this.renderer?.invalidatePageCache();
    this.selection = new Set();
    this.renderDry();
    this.emitSelectionState();
    this.changed();
    return true;
  }
}

function cloneSelectionStroke(stroke: Stroke): Stroke {
  return {
    ...stroke,
    pts: [...stroke.pts],
    style: stroke.style ? cloneStrokeStyle(stroke.style) : undefined,
  };
}

function cloneSelectionImage(image: CanvasImage): CanvasImage {
  return { ...image };
}

function cloneSelectionLinkSticker(sticker: LinkStickerV1): LinkStickerV1 {
  return {
    ...sticker,
    target: { ...sticker.target },
    sourceObjectIds: sticker.sourceObjectIds ? [...sticker.sourceObjectIds] : undefined,
  };
}
