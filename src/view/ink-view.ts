/**
 * `TextFileView` for `*.ink.md`: toolbar + drawing surface + text-layer panel.
 *
 * Layout (all inside `contentEl`):
 *
 *   .inkedmark-view
 *     .inkedmark-toolbar          (built by Toolbar)
 *     .inkedmark-surface          (built by InkSurface: canvases + input)
 *     .inkedmark-textpanel        (searchable markdown body)
 *
 * The view owns file persistence, data-safety protection, the text layer and
 * recognition; all drawing/erasing/selection/zoom lives in `InkSurface`, which
 * is shared with the inline-block editor.
 */

import {
  Notice,
  Platform,
  TextFileView,
  TFile,
  apiVersion,
  normalizePath,
  type WorkspaceLeaf,
} from "obsidian";
import {
  AUTO_RECOGNIZE_IDLE_MS,
  BLOCK_LABEL,
  BUILD_ID,
  PALETTE,
  VIEW_TYPE_INK,
} from "../constants";
import {
  type InkDocument,
  documentBounds,
  emptyDocument,
  ensureDocumentPaper,
  hasCanvasObjects,
  primaryRegion,
  strokeListContentHash,
  strokeCount,
} from "../model/document";
import { buildInkFile, parseInkFile, splitFrontmatter } from "../model/serialize";
import {
  formatLinkStickerBacklink,
  linkStickerIdFromSubpath,
  rewriteLinkStickerBacklinks,
  rewriteLinkStickerTargetPaths,
  type LinkStickerV1,
  type MarkdownLinkTargetV1,
} from "../model/link-sticker";
import { InkPersistenceState } from "../model/persistence";
import type { RecognitionProvider } from "../recognition/provider";
import { MANUAL_PROVIDER_ID } from "../recognition/manual";
import { providerLabel } from "../recognition/registry";
import {
  hasLegacyTextSection,
  readPageTextSection,
  readPageTextSections,
  readTextSection,
  writePagedTextSections,
  writePageTextSection,
  writeTextSection,
} from "../recognition/text-layer";
import {
  boundedRecognitionPages,
  fixedRecognitionPages,
  strokesInBounds,
  strokesOnPage,
} from "../recognition/page";
import { recognizePagesSequentially } from "../recognition/page-batch";
import { pageCountForHeight, paperHeightForContent } from "../model/paper-layout";
import { ICON_INK_PEN } from "../icons";
import { InkSurface } from "./ink-surface";
import {
  Toolbar,
  applyPresetToToolbarState,
  type ToolbarState,
  toolbarStateFromPreset,
} from "./toolbar";
import type InkedMarkPlugin from "../main";
import type { InputFixture } from "../input/diagnostics";
import { ConfirmModal } from "../ui/confirm-modal";
import {
  MarkdownLinkSubpathModal,
  MarkdownLinkTargetModal,
  collectMarkdownLinkSubpathChoices,
  linkTargetFromChoice,
} from "../ui/markdown-link-target-modal";
import { configurePdfWorker, PdfDocumentController } from "../pdf/pdf-controller";
import {
  clampPdfPageIndex,
  layoutPdfPages,
  pdfSourceGeometryEqual,
  type PdfSourceV1,
} from "../model/pdf-document";

/** Keep Android attachment paths comfortably below filesystem component limits. */
function imageAttachmentFolderName(basename: string): string {
  if (basename.length <= 72) return `${basename}.assets`;
  let hash = 2166136261;
  for (let index = 0; index < basename.length; index++) {
    hash ^= basename.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${basename.slice(0, 56)}-${(hash >>> 0).toString(16).padStart(8, "0")}.assets`;
}

export class InkView extends TextFileView {
  private doc: InkDocument;
  private bodyText = "";

  private built = false;
  private surface: InkSurface | null = null;
  private toolbar: Toolbar | null = null;
  private pdfLoadRevision = 0;
  private pendingLinkStickerFocusId: string | null = null;
  private readonly toolState: ToolbarState;
  private readonly buildLabel: string;

  // Text-layer panel (searchable markdown body — prose only; frontmatter hidden).
  private textPanelEl: HTMLElement | null = null;
  private textArea: HTMLTextAreaElement | null = null;
  private showTextPanel = false;
  private frontmatter = "";

  // Auto-recognition idle timer (opt-in setting).
  private autoRecognizeTimer = 0;
  private saveDebounceTimer = 0;
  private savePending = false;
  private saveRevision = 0;
  private serializedCache: { revision: number; data: string } | null = null;
  private serializationTimings: Array<{ durationMs: number; bytes: number }> = [];

  /** Preserves exact loaded bytes until a real edit; also guards suspect loads. */
  private readonly persistence = new InkPersistenceState();
  /** One-time additive migration for legacy ruled/grid notes with existing ink. */
  private paperMigrationPending = false;

  // Diagnostic HUD state (toggled via command / settings).
  private debug: boolean;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: InkedMarkPlugin,
  ) {
    super(leaf);
    this.buildLabel = `v${plugin.manifest.version} · ${BUILD_ID}`;
    this.debug = plugin.settings.debugHud;
    this.doc = emptyDocument(plugin.settings.paperWidth);
    ensureDocumentPaper(
      this.doc,
      plugin.settings.paperTemplate,
      plugin.settings.paperTemplateSpacing,
      plugin.settings.paperColor,
    );
    const preset =
      plugin.settings.penPresets.find((item) => item.id === plugin.settings.activePresetId) ??
      plugin.settings.penPresets[0];
    this.toolState = toolbarStateFromPreset(preset);
    if (preset.style.tool !== "eraser") this.toolState.eraserSize = plugin.settings.eraserSize;
  }

  getViewType(): string {
    return VIEW_TYPE_INK;
  }

  override getIcon(): string {
    return ICON_INK_PEN;
  }

  override getDisplayText(): string {
    return this.file?.basename ?? "Ink note";
  }

  // --- TextFileView persistence ---------------------------------------------

  getViewData(): string {
    // Data-safety: when the last load looked wrong (an empty read of a
    // non-empty file, or a data block we couldn't decode), never rebuild the
    // file - echo the original bytes back so a save cannot wipe ink we failed
    // to parse. iCloud "dataless" placeholders and partial syncs are the
    // realistic triggers for both cases.
    if (this.serializedCache?.revision === this.saveRevision) return this.serializedCache.data;
    const started = performance.now();
    const data = this.persistence.output(() => buildInkFile(this.bodyText, this.doc));
    const durationMs = performance.now() - started;
    this.serializedCache = { revision: this.saveRevision, data };
    this.serializationTimings.push({ durationMs, bytes: data.length });
    if (this.serializationTimings.length > 64) this.serializationTimings.shift();
    return data;
  }

  setViewData(data: string, _clear: boolean): void {
    window.clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = 0;
    const parsed = parseInkFile(data, this.plugin.settings.paperWidth);
    const emptyReadOfRealFile = data.trim().length === 0 && (this.file?.stat.size ?? 0) > 0;
    const unreadableBlock = parsed.doc === null && data.includes(`%%${BLOCK_LABEL}`);
    this.persistence.load(data, emptyReadOfRealFile || unreadableBlock);
    this.saveRevision += 1;
    this.serializedCache = { revision: this.saveRevision, data };
    this.savePending = false;
    if (this.persistence.isProtected) {
      new Notice(
        "inklayer: couldn't read this note's ink data (incomplete sync?). " +
          "The note is protected until it loads cleanly - your ink on disk is safe. " +
          "Reopen it once the file has fully synced.",
        10000,
      );
    }
    this.bodyText = parsed.body;
    this.doc = parsed.doc ?? emptyDocument(this.plugin.settings.paperWidth);
    this.paperMigrationPending =
      parsed.doc !== null &&
      parsed.doc.paper === undefined &&
      this.plugin.settings.paperTemplate !== "plain" &&
      strokeCount(this.doc) > 0;
    ensureDocumentPaper(
      this.doc,
      this.plugin.settings.paperTemplate,
      this.plugin.settings.paperTemplateSpacing,
      this.plugin.settings.paperColor,
    );
    this.syncPanelFromBody();
    if (this.built) {
      this.surface?.setDocument(this.doc);
      this.focusPendingLinkSticker();
      this.updateStatus();
      this.flushPaperMigration();
      void this.loadPdfSource();
    }
  }

  /** Load the panel with the body's prose, keeping frontmatter aside. */
  private syncPanelFromBody(): void {
    const { frontmatter, prose } = splitFrontmatter(this.bodyText);
    this.frontmatter = frontmatter;
    if (this.textArea) this.textArea.value = prose;
  }

  clear(): void {
    this.persistence.reset();
    this.bodyText = "";
    this.doc = emptyDocument(this.plugin.settings.paperWidth);
    this.saveRevision += 1;
    this.serializedCache = null;
    this.savePending = false;
    ensureDocumentPaper(
      this.doc,
      this.plugin.settings.paperTemplate,
      this.plugin.settings.paperTemplateSpacing,
      this.plugin.settings.paperColor,
    );
    if (this.built) this.surface?.setDocument(this.doc);
  }

  // --- Lifecycle ------------------------------------------------------------

  override async onOpen(): Promise<void> {
    this.buildDom();
    this.built = true;
    this.focusPendingLinkSticker();
    this.flushPaperMigration();
    void this.loadPdfSource();
    void this.plugin.maybeShowScribbleNotice();
  }

  override async onClose(): Promise<void> {
    window.clearTimeout(this.autoRecognizeTimer);
    this.flushScheduledSave();
    this.surface?.destroy();
    this.surface = null;
    this.toolbar?.destroy();
    this.toolbar = null;
    this.contentEl.empty();
    this.built = false;
  }

  override onResize(): void {
    this.surface?.layout();
  }

  override setEphemeralState(state: unknown): void {
    super.setEphemeralState(state);
    const subpath =
      typeof state === "object" && state !== null && "subpath" in state
        ? (state as { subpath?: unknown }).subpath
        : null;
    const id = linkStickerIdFromSubpath(subpath);
    if (!id) return;
    this.pendingLinkStickerFocusId = id;
    this.focusPendingLinkSticker();
  }

  private focusPendingLinkSticker(): void {
    const id = this.pendingLinkStickerFocusId;
    if (!id || !this.surface) return;
    window.requestAnimationFrame(() => {
      if (this.surface?.focusLinkSticker(id)) this.pendingLinkStickerFocusId = null;
    });
  }

  /** Reset zoom to 1 and scroll back to the top ("fit / reset"). */
  resetView(): void {
    this.surface?.resetView();
  }

  zoomIn(): void {
    this.surface?.zoomIn();
  }

  zoomOut(): void {
    this.surface?.zoomOut();
  }

  /** Enable/disable the on-screen pointer-event overlay. */
  setDebug(enabled: boolean): void {
    this.debug = enabled;
    this.surface?.setDebug(enabled);
    this.updateStatus();
  }

  /** Ordered fixed-paper/PDF pages used by whole-note recognition. */
  private wholeNoteRecognitionPages() {
    const strokes = primaryRegion(this.doc).strokes;
    if (this.doc.pdf) {
      const layout = layoutPdfPages(this.doc.pdf);
      return boundedRecognitionPages(
        strokes,
        layout.pages.map((page) => ({
          minX: page.x,
          minY: page.y,
          maxX: page.x + page.width,
          maxY: page.y + page.height,
        })),
      );
    }
    const maxY = documentBounds(this.doc)?.maxY ?? null;
    const pageCount = pageCountForHeight(paperHeightForContent(maxY));
    return fixedRecognitionPages(strokes, pageCount);
  }

  /**
   * Recognize this note one logical/PDF page at a time. Existing legacy whole-note
   * text migrates atomically only after every non-empty page succeeds. Once the
   * note is page-managed, successful pages update independently while failed pages
   * preserve their previous text and hash. Stroke payloads are never rewritten here.
   */
  async recognize(provider: RecognitionProvider, auto = false): Promise<void> {
    if (this.persistence.isProtected) {
      if (!auto) {
        new Notice("inklayer: this note is protected until its ink data loads cleanly.");
      }
      return;
    }
    if (provider.id === MANUAL_PROVIDER_ID) {
      if (!auto) {
        if (!this.showTextPanel) this.toggleTextPanel();
        new Notice("inklayer: manual transcription — type it in the text-layer panel.");
      }
      return;
    }

    const pages = this.wholeNoteRecognitionPages();
    const legacy = hasLegacyTextSection(this.bodyText);
    const progress = new Notice(
      `inklayer: preparing page-by-page recognition (${pages.length} pages)…`,
      0,
    );
    const result = await recognizePagesSequentially(
      provider,
      pages,
      legacy ? {} : (this.doc.recognizedPageHashes ?? {}),
      {
        force: legacy,
        onPageStart: (pageNumber, ordinal, total) =>
          progress.setMessage(
            `inklayer: recognizing page ${pageNumber} (${ordinal}/${total})…`,
          ),
        onProgress: (pageNumber, message) =>
          progress.setMessage(`inklayer: page ${pageNumber} — ${message}`),
      },
    );

    try {
      if (legacy && result.failures.length > 0) {
        if (!auto) {
          new Notice(
            `inklayer: page-by-page migration stopped; legacy transcription was preserved. Failed pages: ${result.failures.map((item) => item.pageNumber).join(", ")}.`,
            8000,
          );
        }
        return;
      }

      let nextBody = this.bodyText;
      const nextHashes: Record<string, string> = legacy ? {} : { ...this.doc.recognizedPageHashes };
      let changed = false;

      if (legacy) {
        const pageTexts: Record<string, string> = {};
        for (const update of result.updates) {
          nextHashes[String(update.pageNumber)] = update.hash;
          if (update.text) pageTexts[String(update.pageNumber)] = update.text;
        }
        nextBody = writePagedTextSections(this.bodyText, pageTexts);
        changed =
          nextBody !== this.bodyText ||
          this.doc.recognizedHash !== undefined ||
          JSON.stringify(nextHashes) !== JSON.stringify(this.doc.recognizedPageHashes ?? {});
      } else {
        const lastPage = pages.length;
        for (const page of Object.keys(readPageTextSections(nextBody))) {
          if (Number(page) > lastPage) {
            nextBody = writePageTextSection(nextBody, Number(page), "");
            delete nextHashes[page];
            changed = true;
          }
        }
        for (const update of result.updates) {
          const pageKey = String(update.pageNumber);
          const previousText = readPageTextSection(nextBody, update.pageNumber) ?? "";
          if (previousText !== update.text) {
            nextBody = writePageTextSection(nextBody, update.pageNumber, update.text);
            changed = true;
          }
          if (nextHashes[pageKey] !== update.hash) {
            nextHashes[pageKey] = update.hash;
            changed = true;
          }
        }
        if (this.doc.recognizedHash !== undefined) changed = true;
      }

      if (changed) {
        this.bodyText = nextBody;
        this.syncPanelFromBody();
        this.doc.recognizedHash = undefined;
        this.doc.recognizedPageHashes = Object.keys(nextHashes).length > 0 ? nextHashes : undefined;
        if (!auto && !this.showTextPanel) this.toggleTextPanel();
        this.markDirtyAndRequestSave();
      }

      if (!auto) {
        if (result.failures.length > 0) {
          new Notice(
            `inklayer: updated ${result.updates.length} pages; failed pages kept their previous text: ${result.failures.map((item) => item.pageNumber).join(", ")}.`,
            8000,
          );
        } else if (changed) {
          new Notice(
            `inklayer: page-by-page transcription updated (${result.updates.length} changed, ${result.skipped.length} unchanged).`,
          );
        } else {
          new Notice("inklayer: all page transcriptions are already up to date.");
        }
      }
    } finally {
      progress.hide();
    }
  }

  /** Recognize only the fixed paper page currently centered in the viewport. */
  async recognizeCurrentPage(provider: RecognitionProvider, auto = false): Promise<void> {
    if (this.persistence.isProtected) {
      if (!auto) {
        new Notice("inklayer: this note is protected until its ink data loads cleanly.");
      }
      return;
    }

    const pageIndex = this.surface?.currentPageIndex() ?? 0;
    const pageNumber = pageIndex + 1;
    const allStrokes = primaryRegion(this.doc).strokes;
    const strokes = this.doc.pdf
      ? strokesInBounds(
          allStrokes,
          this.surface?.currentPageBounds() ?? {
            minX: 0,
            minY: 0,
            maxX: this.doc.view.width,
            maxY: Number.MAX_SAFE_INTEGER,
          },
        )
      : strokesOnPage(allStrokes, pageIndex);
    const hash = strokeListContentHash(strokes);
    const pageKey = String(pageNumber);

    if (strokes.length === 0) {
      if (readPageTextSection(this.bodyText, pageNumber) !== null) {
        this.bodyText = writePageTextSection(this.bodyText, pageNumber, "");
        this.syncPanelFromBody();
        this.doc.recognizedHash = undefined;
        this.doc.recognizedPageHashes = {
          ...this.doc.recognizedPageHashes,
          [pageKey]: hash,
        };
        this.markDirtyAndRequestSave();
        if (!auto) {
          new Notice(`inklayer: page ${pageNumber} is empty — cleared its transcription.`);
        }
      } else if (!auto) {
        new Notice(`inklayer: page ${pageNumber} has nothing to recognize yet.`);
      }
      return;
    }

    if (provider.requiresNetwork && this.doc.recognizedPageHashes?.[pageKey] === hash) {
      if (!auto) {
        new Notice(`inklayer: page ${pageNumber} transcription is already up to date.`);
      }
      return;
    }

    const progress =
      provider.id === MANUAL_PROVIDER_ID
        ? null
        : new Notice(`inklayer: recognizing page ${pageNumber}…`, 0);
    try {
      const result = await provider.recognize({
        strokes,
        pageNumber,
        onProgress: (message) =>
          progress?.setMessage(`inklayer: page ${pageNumber} — ${message}`),
      });
      if (result.text.trim()) {
        this.bodyText = writePageTextSection(this.bodyText, pageNumber, result.text);
        this.syncPanelFromBody();
        this.doc.recognizedHash = undefined;
        this.doc.recognizedPageHashes = {
          ...this.doc.recognizedPageHashes,
          [pageKey]: hash,
        };
        if (!auto && !this.showTextPanel) this.toggleTextPanel();
        this.markDirtyAndRequestSave();
        new Notice(
          `inklayer: page ${pageNumber} transcription added to the text layer — review and edit it.`,
        );
      } else if (!auto) {
        new Notice(
          `inklayer: manual transcription for page ${pageNumber} — type it in the text-layer panel.`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`inklayer page ${pageNumber} recognition failed: ${message}`, 8000);
    } finally {
      progress?.hide();
    }
  }

  /**
   * Debounced background recognition: fires once the ink has been idle for a
   * while. Opt-in, and never prompts — it only runs for a network provider the
   * user has already consented to. The content-hash check in `recognize` makes
   * redundant fires free.
   */
  private scheduleAutoRecognize(): void {
    window.clearTimeout(this.autoRecognizeTimer);
    if (!this.plugin.settings.autoRecognize) return;
    if (!this.plugin.settings.cloudConsentGiven) return;
    if (!this.plugin.activeProvider().requiresNetwork) return;
    this.autoRecognizeTimer = window.setTimeout(() => {
      void this.plugin.runRecognition(this, true);
    }, AUTO_RECOGNIZE_IDLE_MS);
  }

  /** Show/hide the text-layer panel (searchable markdown body). */
  toggleTextPanel(): void {
    this.showTextPanel = !this.showTextPanel;
    if (!this.textPanelEl || !this.textArea) return;
    this.textPanelEl.style.display = this.showTextPanel ? "" : "none";
    if (this.showTextPanel) {
      this.syncPanelFromBody();
      this.textArea.focus();
    }
    this.surface?.layout();
  }

  private openLinkStickerPicker(): void {
    if (!this.file || !this.surface) return;
    new MarkdownLinkTargetModal(this.app, this.file.path, (file) => {
      void this.openLinkStickerSubpathPicker(file);
    }).open();
  }

  private async openLinkStickerSubpathPicker(file: TFile): Promise<void> {
    const choices = await collectMarkdownLinkSubpathChoices(this.app, file);
    if (choices.length === 0) {
      new Notice(`inklayer: no linkable content found in ${file.path}.`);
      return;
    }
    new MarkdownLinkSubpathModal(this.app, file, choices, (choice) => {
      const sticker = this.surface?.createLinkSticker(linkTargetFromChoice(file, choice));
      if (!sticker) {
        new Notice("inklayer: the link sticker could not be placed on the current page.");
      }
    }).open();
  }

  private async copyLinkStickerBacklink(sticker: LinkStickerV1, pageNumber: number): Promise<void> {
    if (!this.file) return;
    const link = formatLinkStickerBacklink(this.file.path, sticker, pageNumber);
    try {
      await navigator.clipboard.writeText(link);
      new Notice("inklayer: backlink copied. Paste it into any Markdown note in this Vault.");
    } catch (error) {
      console.error("inklayer: clipboard write failed", error);
      const textarea = activeDocument.createElement("textarea");
      textarea.value = link;
      textarea.setCssStyles({ position: "fixed", opacity: "0", pointerEvents: "none" });
      activeDocument.body.appendChild(textarea);
      textarea.select();
      const copied = activeDocument.execCommand("copy");
      textarea.remove();
      new Notice(
        copied
          ? "inklayer: backlink copied."
          : `inklayer: clipboard unavailable — copy this link manually: ${link}`,
        copied ? 4000 : 12000,
      );
    }
  }

  private async openMarkdownLink(target: MarkdownLinkTargetV1): Promise<void> {
    if (!this.file) return;
    const destination = target.path + (target.subpath ?? "");
    try {
      await this.app.workspace.openLinkText(destination, this.file.path, false);
    } catch (error) {
      console.error("inklayer: linked Markdown note could not be opened", error);
      new Notice(`inklayer: linked note not found — ${target.path}`, 8000);
    }
  }
  /** Rewrite in-memory sticker destinations when Obsidian renames a Markdown file. */
  rewriteLinkStickerTargetPath(oldPath: string, newPath: string): boolean {
    if (this.persistence.isProtected) return false;
    const changed = rewriteLinkStickerTargetPaths(this.doc, oldPath, newPath);
    if (changed === 0) return false;
    this.surface?.refreshLinkStickers();
    this.markDirtyAndRequestSave();
    return true;
  }

  /** Rewrite copied inklayer backlink wikilinks in this open note after a rename. */
  rewriteHandwritingBacklinks(oldPath: string, newPath: string): boolean {
    if (this.persistence.isProtected) return false;
    const next = rewriteLinkStickerBacklinks(this.bodyText, oldPath, newPath);
    if (next === this.bodyText) return false;
    this.bodyText = next;
    this.syncPanelFromBody();
    this.markDirtyAndRequestSave();
    return true;
  }
  // --- DOM construction -----------------------------------------------------

  private buildDom(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("inkedmark-view");

    const dark = activeDocument.body.classList.contains("theme-dark");

    const palette = [...PALETTE, ...this.plugin.settings.customColors];
    const paper = ensureDocumentPaper(
      this.doc,
      this.plugin.settings.paperTemplate,
      this.plugin.settings.paperTemplateSpacing,
      this.plugin.settings.paperColor,
    );
    this.toolbar = new Toolbar(
      root,
      palette,
      this.toolState,
      {
        onToolChange: (tool) => this.surface?.setTool(tool),
        onColorChange: () => undefined,
        onSizeChange: () => undefined,
        onEraserSizeChange: (size) => {
          this.surface?.setEraserSize(size);
        },
        onEraserSizeCommit: (size) => void this.plugin.setEraserSize(size),
        onSelectionShapeChange: (shape) => this.surface?.setSelectionShape(shape),
        onSelectionColorChange: (color) => this.surface?.recolorSelection(color),
        onSelectionScale: (factor) => this.surface?.scaleSelection(factor),
        onSelectionThicknessScale: (factor) => this.surface?.scaleSelectionThickness(factor),
        onCreateLinkSticker: () => this.openLinkStickerPicker(),
        onCopySelectionLink: () => {
          if (!this.surface?.copySelectedLinkSticker()) {
            new Notice("inklayer: select a link sticker before copying its backlink.");
          }
        },
        onDeleteSelection: () => this.surface?.deleteSelected(),
        onInsertImage: () => this.openImagePicker(),
        onPressureToggle: () => undefined,
        onPresetSelect: (preset) => {
          this.surface?.setTool(preset.style.tool);
          void this.plugin.setActivePreset(preset.id);
        },
        onPresetUpdate: (preset) => void this.plugin.updatePenPreset(preset),
        onPenBoxPositionChange: (dock, offsetY) =>
          void this.plugin.setPenBoxPosition(dock, offsetY),
        onPageTemplateChange: (template, spacing) => {
          this.surface?.setPageTemplate(template, spacing);
        },
        onPageColorChange: (color) => {
          this.surface?.setPageColor(color);
        },
        onPaperWidthChange: (width) => {
          const accepted = this.surface?.setPaperWidth(width) ?? false;
          if (!accepted) {
            new Notice(
              "inklayer: this width would crop existing handwriting. Choose a wider paper.",
            );
          }
          return accepted;
        },
        onPageTemplateLockChange: (locked) => this.changePageTemplateLock(locked),
        onToggleDocumentOverview: () => this.surface?.toggleDocumentOverview(),
        onManagePresets: () => this.plugin.openPenBoxManager(() => this.refreshPenBox()),
        onUndo: () => this.surface?.undo(),
        onRedo: () => this.surface?.redo(),
        onClear: () => this.clearStrokes(),
        onZoomIn: () => this.zoomIn(),
        onZoomOut: () => this.zoomOut(),
        onZoomReset: () => this.resetView(),
        onToggleText: () => this.toggleTextPanel(),
        onRecognizeCurrentPage: () => void this.plugin.runRecognition(this, false, "current-page"),
        onRecognize: () => void this.plugin.runRecognition(this),
      },
      {
        presets: this.plugin.settings.penPresets,
        penBoxDock: this.plugin.settings.penBoxDock,
        penBoxOffsetY: this.plugin.settings.penBoxOffsetY,
        pageTemplate: paper.template,
        pageTemplateSpacing: paper.spacing,
        pageTemplateLocked: this.doc.pdf ? true : paper.locked,
        pageColor: paper.color,
        paperWidth: this.doc.view.width,
        pdfMode: this.doc.pdf !== undefined,
      },
    );

    this.surface = new InkSurface(
      root,
      this.doc,
      this.toolState,
      {
        paperWidth: this.plugin.settings.paperWidth,
        desynchronizedCanvas: this.plugin.settings.desynchronizedCanvas,
        wetPreviewScheduling: this.plugin.settings.wetPreviewScheduling,
        pointerInputMode: this.plugin.settings.pointerInputMode,
        predictedInk: this.plugin.settings.predictedInk,
        predictionDistancePx: this.plugin.settings.predictionDistancePx,
        highlighterAlpha: this.plugin.settings.highlighterAlpha,
        darkTheme: dark,
        pageTemplate: paper.template,
        pageTemplateSpacing: paper.spacing,
        pageColor: paper.color,
        debug: this.debug,
        resolveImageSrc: (path) => this.resolveImageSrc(path),
      },
      {
        onInputStart: () => this.cancelScheduledSave(),
        onMutate: () => this.markDirtyForSave(),
        onChange: () => {
          this.scheduleAutoRecognize();
          this.scheduleSave();
        },
        onStatus: () => this.updateStatus(),
        isLocked: () => {
          if (!this.persistence.isProtected) return false;
          new Notice("inklayer: this note is protected until its ink data loads cleanly.");
          return true;
        },
        onToolChange: () => this.toolbar?.setState(this.toolState),
        onSelectionChange: (count, shape) => this.toolbar?.setSelectionState(count, shape),
        onPageTemplateStateChange: (next) => this.toolbar?.setPageTemplateState(next),
        onDocumentOverviewChange: (open) => this.toolbar?.setDocumentOverviewOpen(open),
        onPageChange: (pageIndex) => {
          if (this.doc.view.pageIndex === pageIndex) return;
          this.doc.view.pageIndex = pageIndex;
          this.markDirtyAndRequestSave();
        },
        onOpenMarkdownLink: (target) => void this.openMarkdownLink(target),
        onCopyLinkSticker: (sticker, pageNumber) =>
          void this.copyLinkStickerBacklink(sticker, pageNumber),
      },
    );

    // Text-layer panel: the searchable markdown body (transcription, links, tags).
    this.textPanelEl = root.createDiv({ cls: "inkedmark-textpanel" });
    this.textPanelEl.createDiv({
      cls: "inkedmark-textpanel-label",
      text: "Text layer — searchable transcription, [[links]], #tags",
    });
    this.textArea = this.textPanelEl.createEl("textarea", { cls: "inkedmark-textpanel-input" });
    this.textArea.placeholder = "Transcription, key points, [[links]], #tags…";
    this.syncPanelFromBody();
    this.textPanelEl.style.display = this.showTextPanel ? "" : "none";
    this.registerDomEvent(this.textArea, "input", () => {
      if (!this.textArea) return;
      // The panel edits prose only; frontmatter is preserved untouched.
      this.bodyText = this.frontmatter + this.textArea.value;
      this.markDirtyAndRequestSave();
    });

    // Repaint when the theme flips so monochrome ink re-adapts to the paper.
    this.registerEvent(
      this.app.workspace.on("css-change", () => {
        this.surface?.setDarkTheme(activeDocument.body.classList.contains("theme-dark"));
      }),
    );
    this.registerDomEvent(this.contentEl, "keydown", (e) => {
      this.surface?.handleKeyDown(e);
    });
    this.registerDomEvent(this.contentEl, "paste", (event: ClipboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.matches("input, textarea") || target.isContentEditable)
      ) {
        return;
      }
      const files = Array.from(event.clipboardData?.items ?? [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (files.length === 0) return;
      event.preventDefault();
      void this.importImageFiles(files);
    });
    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (activeDocument.visibilityState === "hidden") this.flushScheduledSave();
    });

    this.updateStatus();
  }

  private openImagePicker(): void {
    const input = this.contentEl.createEl("input", {
      attr: {
        type: "file",
        accept: "image/png,image/jpeg,image/webp",
        multiple: "true",
      },
    });
    input.style.display = "none";
    input.addEventListener(
      "change",
      () => {
        const files = Array.from(input.files ?? []);
        input.remove();
        if (files.length > 0) void this.importImageFiles(files);
      },
      { once: true },
    );
    input.click();
  }

  private async importImageFiles(files: readonly File[]): Promise<void> {
    if (this.persistence.isProtected) {
      new Notice("inklayer: this note is protected until its ink data loads cleanly.");
      return;
    }
    if (!this.file || !this.surface) {
      new Notice("inklayer: save the ink note before inserting an image.");
      return;
    }
    const supported = new Map([
      ["image/png", "png"],
      ["image/jpeg", "jpg"],
      ["image/webp", "webp"],
    ]);
    for (const file of files) {
      const extension = supported.get(file.type);
      if (!extension) {
        new Notice("inklayer: only PNG, JPEG, and WebP images are supported.");
        continue;
      }
      try {
        const dimensions = await readImageDimensions(file);
        const parent = this.file.parent?.path ?? "";
        const attachmentName = imageAttachmentFolderName(this.file.basename);
        const folder = normalizePath((parent ? parent + "/" : "") + attachmentName);
        if (!this.app.vault.getAbstractFileByPath(folder)) {
          await this.app.vault.createFolder(folder);
        }
        let id = "img-" + createImageId();
        let vaultPath = normalizePath(folder + "/" + id + "." + extension);
        while (this.app.vault.getAbstractFileByPath(vaultPath)) {
          id = "img-" + createImageId();
          vaultPath = normalizePath(folder + "/" + id + "." + extension);
        }
        await this.app.vault.createBinary(vaultPath, await file.arrayBuffer());
        const rawName = file.name.replace(/\.[^.]+$/, "").trim();
        const alt = rawName && rawName.toLowerCase() !== "image" ? rawName : "Pasted image";
        const inserted = this.surface.insertImage({
          id,
          path: "./" + attachmentName + "/" + id + "." + extension,
          alt,
          originalWidth: dimensions.width,
          originalHeight: dimensions.height,
        });
        if (!inserted) new Notice("inklayer: the image could not be placed on this page.");
      } catch (error) {
        console.error("inklayer: failed to import image", error);
        new Notice("inklayer: the image could not be imported.");
      }
    }
  }

  private resolveImageSrc(path: string): string | null {
    if (!this.file) return null;
    const attachment = this.app.metadataCache.getFirstLinkpathDest(path, this.file.path);
    if (attachment) return this.app.vault.getResourcePath(attachment);
    const parent = this.file.parent?.path ?? "";
    const directPath = normalizePath((parent ? parent + "/" : "") + path.replace(/^\.\//, ""));
    const direct = this.app.vault.getAbstractFileByPath(directPath);
    return direct instanceof TFile ? this.app.vault.getResourcePath(direct) : null;
  }

  /** Load the immutable source PDF and attach its lazy renderer below the ink. */
  private async loadPdfSource(): Promise<void> {
    const revision = ++this.pdfLoadRevision;
    const expected = this.doc.pdf;
    if (!expected || !this.surface) {
      this.surface?.setPagedBackgroundProvider(null);
      return;
    }
    const sourceFile = this.resolvePdfSourceFile(expected);
    if (!sourceFile) {
      this.surface.setPagedBackgroundProvider(null);
      new Notice(
        `inklayer: source PDF not found: ${expected.path}. The sidecar ink remains safe.`,
        10000,
      );
      return;
    }
    const progress = new Notice("inklayer: loading PDF pages…", 0);
    let controller: PdfDocumentController | null = null;
    try {
      await configurePdfWorker(this.app, this.plugin.manifest.id);
      controller = await PdfDocumentController.open(this.app, sourceFile);
      if (revision !== this.pdfLoadRevision || !this.surface) {
        return;
      }
      const fingerprintConflict =
        expected.fingerprint.length > 0 &&
        controller.source.fingerprint.length > 0 &&
        expected.fingerprint !== controller.source.fingerprint;
      const sameGeometry = pdfSourceGeometryEqual(expected, controller.source);
      const hasCanvasContent = hasCanvasObjects(this.doc);
      if ((fingerprintConflict || !sameGeometry) && hasCanvasContent) {
        new Notice(
          "inklayer: the source PDF changed after annotations were created. " +
            "Rendering is paused so existing ink is not silently moved.",
          12000,
        );
        return;
      }
      const refreshedSource = controller.source.fingerprint
        ? controller.source
        : { ...controller.source, fingerprint: expected.fingerprint };
      if (
        expected.fingerprint !== refreshedSource.fingerprint ||
        !sameGeometry ||
        expected.path !== refreshedSource.path
      ) {
        this.doc.pdf = refreshedSource;
        this.doc.view.width = layoutPdfPages(refreshedSource).width;
        this.surface.setDocument(this.doc);
        this.markDirtyAndRequestSave();
      }
      const pageIndex = clampPdfPageIndex(this.doc.view.pageIndex, refreshedSource.pages.length);
      if (this.doc.view.pageIndex !== pageIndex) {
        this.doc.view.pageIndex = pageIndex;
        this.markDirtyAndRequestSave();
      }
      this.surface.setPagedBackgroundProvider(controller);
      progress.setMessage(`inklayer: ${controller.source.pages.length} PDF pages ready.`);
      controller = null;
      this.updateStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("inklayer: failed to load PDF source", error);
      new Notice(`inklayer: PDF loading failed — ${message}`, 10000);
    } finally {
      controller?.destroy();
      progress.hide();
    }
  }

  private resolvePdfSourceFile(source: PdfSourceV1): TFile | null {
    const direct = this.app.vault.getAbstractFileByPath(source.path);
    if (direct instanceof TFile && direct.extension.toLowerCase() === "pdf") return direct;
    const frontmatterSource: unknown = this.file
      ? this.app.metadataCache.getFileCache(this.file)?.frontmatter?.source
      : null;
    if (typeof frontmatterSource !== "string" || !this.file) return null;
    const linkpath = frontmatterSource.replace(/^\[\[/, "").replace(/\]\]$/, "");
    const linked = this.app.metadataCache.getFirstLinkpathDest(linkpath, this.file.path);
    return linked instanceof TFile && linked.extension.toLowerCase() === "pdf" ? linked : null;
  }

  private async changePageTemplateLock(locked: boolean): Promise<boolean> {
    if (!this.surface) return false;
    if (!locked && hasCanvasObjects(this.doc)) {
      const confirmed = await ConfirmModal.confirm(this.app, {
        title: "Unlock paper layout?",
        message:
          "The ruled/grid geometry is anchored to this canvas content. Unlocking allows the template or spacing to move relative to existing ink and images.",
        cta: "Unlock paper",
      });
      if (!confirmed) return false;
    }
    return this.surface.setPageTemplateLocked(locked);
  }

  startInputLab(): boolean {
    if (!this.surface || this.surface.isInputRecording) return false;
    const platform = Platform.isWin
      ? "Windows"
      : Platform.isMacOS
        ? "macOS"
        : Platform.isLinux
          ? "Linux"
          : Platform.isIosApp
            ? "iOS/iPadOS"
            : Platform.isAndroidApp
              ? "Android/HarmonyOS"
              : "unknown platform";
    this.serializationTimings = [];
    this.surface.startInputRecording({
      name: `input-lab-${new Date().toISOString().replace(/[:.]/g, "-")}`,
      device: `${platform}; dpr=${window.devicePixelRatio}; ${this.plugin.settings.inputLabDeviceModel || "device model not entered"}`,
      app: `inklayer ${this.plugin.manifest.version}; Obsidian API ${apiVersion}`,
      presetId: this.toolState.activePresetId ?? "custom-style",
      notes: "World-space PointerEvent capture; predicted samples are preview-only.",
      inputConfig: {
        wetPreviewScheduling: this.plugin.settings.wetPreviewScheduling,
        pointerInputMode: this.plugin.settings.pointerInputMode,
        predictedInk: this.plugin.settings.predictedInk,
        predictionDistancePx: this.plugin.settings.predictionDistancePx,
        saveDebounceMs: this.plugin.settings.saveDebounceMs,
      },
      environment: {
        deviceModel: this.plugin.settings.inputLabDeviceModel,
        stylus: this.plugin.settings.inputLabStylus,
        operatingSystem: this.plugin.settings.inputLabOperatingSystem,
        obsidianVersion: this.plugin.settings.inputLabObsidianVersion,
        webViewVersion: this.plugin.settings.inputLabWebViewVersion,
        userAgent: "Not captured automatically; use the configured WebView version.",
      },
    });
    return true;
  }

  stopInputLab(): InputFixture | null {
    const fixture = this.surface?.stopInputRecording() ?? null;
    if (!fixture) return null;
    const durations = this.serializationTimings
      .map((item) => item.durationMs)
      .sort((a, b) => a - b);
    const at = (quantile: number): number =>
      durations.length
        ? durations[Math.min(durations.length - 1, Math.ceil(durations.length * quantile) - 1)]
        : 0;
    fixture.metadata.saveDiagnostics = {
      serializationCount: durations.length,
      serializationP50Ms: at(0.5),
      serializationP95Ms: at(0.95),
      serializationMaxMs: durations.length ? durations[durations.length - 1] : 0,
      largestSerializedBytes: this.serializationTimings.length
        ? Math.max(...this.serializationTimings.map((item) => item.bytes))
        : 0,
    };
    return fixture;
  }

  get isInputLabRecording(): boolean {
    return this.surface?.isInputRecording ?? false;
  }

  /** Refresh presets without duplicating view event registrations. */
  private refreshPenBox(): void {
    this.toolbar?.setPresets(this.plugin.settings.penPresets);
    const preset = this.plugin.settings.penPresets.find(
      (item) => item.id === this.plugin.settings.activePresetId,
    );
    if (!preset) return;
    applyPresetToToolbarState(this.toolState, preset);
    this.surface?.setTool(preset.style.tool);
    this.toolbar?.setState(this.toolState);
  }

  /** Toolbar readout: build id + live committed-stroke count + zoom (a testing aid). */
  private updateStatus(): void {
    const engine = providerLabel(this.plugin.settings.recognitionProviderId);
    this.toolbar?.setRecognitionLabels(engine);
    const debugSuffix = this.debug ? ` · ${engine}` : "";
    const guard = this.persistence.isProtected ? " · ⚠ protected (sync)" : "";
    const zoom = Math.round((this.surface?.zoom ?? 1) * 100);
    this.toolbar?.setStatus(
      `${this.buildLabel} · ${strokeCount(this.doc)} strokes` +
        ((this.doc.linkStickers ?? []).length > 0
          ? ` · ${(this.doc.linkStickers ?? []).length} links`
          : "") +
        (this.doc.pdf ? ` · ${this.doc.pdf.pages.length} PDF pages` : "") +
        ` · ${zoom}%` +
        debugSuffix +
        guard,
    );
  }

  private clearStrokes(): void {
    if (!this.surface?.clearStrokes()) return;
    // The auto-transcription mirrors the ink; clearing the page clears it too.
    // (User prose outside the managed section is untouched. Undo restores the
    // strokes but not the transcription - re-run recognition to regenerate it.)
    if (readTextSection(this.bodyText) !== null) {
      this.bodyText = writeTextSection(this.bodyText, "");
      this.syncPanelFromBody();
    }
    this.doc.recognizedHash = undefined;
    this.doc.recognizedPageHashes = undefined;
    this.markDirtyAndRequestSave();
  }

  private markDirtyAndRequestSave(): void {
    this.markDirtyForSave();
    this.scheduleSave();
  }

  private markDirtyForSave(): void {
    this.persistence.markDirty();
    this.saveRevision += 1;
    this.serializedCache = null;
    this.savePending = true;
  }

  private scheduleSave(): void {
    this.savePending = true;
    window.clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = window.setTimeout(
      () => this.flushScheduledSave(),
      this.plugin.settings.saveDebounceMs,
    );
  }

  private cancelScheduledSave(): void {
    window.clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = 0;
    // Keep savePending true. The completed gesture will schedule a new idle
    // window; close/background still forces an immediate flush.
  }

  private flushScheduledSave(): void {
    window.clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = 0;
    if (!this.savePending) return;
    // Precompute after the idle delay so TextFileView's save callback reads a
    // cached string rather than serializing a 2400+ stroke document on pen-up.
    this.getViewData();
    this.savePending = false;
    this.requestSave();
  }

  private flushPaperMigration(): void {
    if (!this.paperMigrationPending || this.persistence.isProtected) return;
    this.paperMigrationPending = false;
    this.markDirtyAndRequestSave();
  }
}

function createImageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

function readImageDimensions(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      if (image.naturalWidth < 1 || image.naturalHeight < 1) {
        reject(new Error("Image has invalid dimensions"));
        return;
      }
      resolve({ width: image.naturalWidth, height: image.naturalHeight });
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Image decode failed"));
    };
    image.src = url;
  });
}
