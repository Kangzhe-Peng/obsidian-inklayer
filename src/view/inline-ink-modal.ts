/**
 * Editor for an inline ```inkedmark``` block: a modal hosting the shared
 * toolbar + `InkSurface`. The host note's reading view / Live Preview can't
 * take pen input in place (the block re-renders on every file change and the
 * page owns scrolling), so editing happens here and committed snapshots are
 * written back into the fenced block while the modal is open.
 *
 * The block's `caption:` line plays the role of the ink note's text layer: it
 * is the block's searchable text, editable in the text panel, and the target
 * of "Recognize handwriting" (the transcription is collapsed to one line).
 *
 * Changes are automatically written back to the host block while editing.
 * Closing (Done, ✕, Escape) flushes the latest snapshot once more.
 */

import { Modal, Notice, Platform } from "obsidian";
import { PALETTE } from "../constants";
import {
  type InkDocument,
  ensureDocumentPaper,
  primaryRegion,
  strokeCount,
} from "../model/document";
import { encodeDocument } from "../model/serialize";
import { MANUAL_PROVIDER_ID } from "../recognition/manual";
import type { RecognitionProvider } from "../recognition/provider";
import { providerLabel } from "../recognition/registry";
import { InkSurface } from "./ink-surface";
import {
  Toolbar,
  applyPresetToToolbarState,
  type ToolbarState,
  toolbarStateFromPreset,
} from "./toolbar";
import type InkedMarkPlugin from "../main";
import { ConfirmModal } from "../ui/confirm-modal";

const INLINE_AUTOSAVE_DEBOUNCE_MS = 800;

export interface InlineInkResult {
  /** The live document is retained for recognition; save code must use payload. */
  doc: InkDocument;
  /** Immutable encoded snapshot captured at the start of a save. */
  payload: string;
  /** Caption text (may be empty); `null` when the block had none and none was added. */
  caption: string | null;
}

export interface InlineInkSaveOutcome {
  saved: boolean;
  status?: "saved" | "recovery" | "failed";
  /** The exact block interior written to the note, when the write succeeded. */
  source?: string;
}

export type InlineInkSaveProgress = (status: "Saving" | "Retrying save") => void;
type InlineInkSaveReturn = void | boolean | InlineInkSaveOutcome;

// `Modal` already owns `doc` (an undocumented read-only getter for the owning
// Document), hence `inkDoc` below — never shadow base-class members here.
export class InlineInkModal extends Modal {
  private surface: InkSurface | null = null;
  private toolbar: Toolbar | null = null;
  private captionPanelEl: HTMLElement | null = null;
  private captionInput: HTMLInputElement | null = null;
  private showCaption = false;
  private caption: string | null;
  private dirty = false;
  /** Strokes changed this session (drives auto-recognition on close). */
  private inkDirty = false;
  private autosaveTimer = 0;
  private saveInFlight: Promise<void> | null = null;
  private saveQueued = false;
  private saveRevision = 0;
  private savedRevision = 0;
  private failedRevision = -1;
  private closing = false;
  private saveStatusEl: HTMLElement | null = null;
  private readonly onVisibilityChange = (): void => {
    if (activeDocument.visibilityState === "hidden") void this.flushAutosave(true);
  };
  private readonly toolState: ToolbarState;

  /**
   * @param inkDoc  document to edit (mutated in place)
   * @param caption the block's current caption, or null when it has none
   * @param onSave  called for each automatic/final save; returning `false` keeps
   *                the current revision unsaved for a later retry
   */
  constructor(
    private readonly plugin: InkedMarkPlugin,
    private readonly inkDoc: InkDocument,
    caption: string | null,
    private readonly onSave: (
      result: InlineInkResult,
      onProgress?: InlineInkSaveProgress,
    ) => InlineInkSaveReturn | Promise<InlineInkSaveReturn>,
  ) {
    super(plugin.app);
    this.caption = caption;
    const { settings } = plugin;
    const needsPaperMigration =
      inkDoc.paper === undefined && settings.paperTemplate !== "plain" && strokeCount(inkDoc) > 0;
    ensureDocumentPaper(
      inkDoc,
      settings.paperTemplate,
      settings.paperTemplateSpacing,
      settings.paperColor,
    );
    this.dirty = needsPaperMigration;
    this.saveRevision = needsPaperMigration ? 1 : 0;
    const preset =
      settings.penPresets.find((item) => item.id === settings.activePresetId) ??
      settings.penPresets[0];
    this.toolState = toolbarStateFromPreset(preset);
    if (preset.style.tool !== "eraser") this.toolState.eraserSize = settings.eraserSize;
  }

  override onOpen(): void {
    const { settings } = this.plugin;
    this.modalEl.addClass("inkedmark-inline-modal");
    this.titleEl.setText("Inline handwriting");
    const root = this.contentEl;
    root.empty();
    root.addClass("inkedmark-inline-editor");

    const dark = activeDocument.body.classList.contains("theme-dark");
    const palette = [...PALETTE, ...settings.customColors];
    const paper = ensureDocumentPaper(
      this.inkDoc,
      settings.paperTemplate,
      settings.paperTemplateSpacing,
      settings.paperColor,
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
        onDeleteSelection: () => this.surface?.deleteSelected(),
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
        onManagePresets: () => this.plugin.openPenBoxManager(() => this.refreshPenBox()),
        onUndo: () => this.surface?.undo(),
        onRedo: () => this.surface?.redo(),
        onClear: () => this.surface?.clearStrokes(),
        onZoomIn: () => this.surface?.zoomIn(),
        onZoomOut: () => this.surface?.zoomOut(),
        onZoomReset: () => this.surface?.resetView(),
        onToggleText: () => this.toggleCaptionPanel(),
        onRecognize: () => void this.plugin.runRecognition(this),
      },
      {
        presets: settings.penPresets,
        penBoxDock: settings.penBoxDock,
        penBoxOffsetY: settings.penBoxOffsetY,
        pageTemplate: paper.template,
        pageTemplateSpacing: paper.spacing,
        pageTemplateLocked: paper.locked,
        pageColor: paper.color,
        paperWidth: this.inkDoc.view.width,
        compact: true,
      },
    );

    this.surface = new InkSurface(
      root,
      this.inkDoc,
      this.toolState,
      {
        paperWidth: settings.paperWidth,
        desynchronizedCanvas: settings.desynchronizedCanvas,
        wetPreviewScheduling: settings.wetPreviewScheduling,
        pointerInputMode: settings.pointerInputMode,
        predictedInk: settings.predictedInk,
        predictionDistancePx: settings.predictionDistancePx,
        highlighterAlpha: settings.highlighterAlpha,
        darkTheme: dark,
        pageTemplate: paper.template,
        pageTemplateSpacing: paper.spacing,
        pageColor: paper.color,
        debug: false,
      },
      {
        onInputStart: () => this.cancelAutosave(),
        onMutate: () => {
          this.markChanged(true);
        },
        onChange: () => this.scheduleAutosave(),
        onStatus: () => this.updateStatus(),
        onToolChange: () => this.toolbar?.setState(this.toolState),
        onSelectionChange: (count, shape) => this.toolbar?.setSelectionState(count, shape),
        onPageTemplateStateChange: (next) => this.toolbar?.setPageTemplateState(next),
      },
    );

    // Caption panel: the block's searchable text (the inline "text layer").
    this.captionPanelEl = root.createDiv({ cls: "inkedmark-textpanel" });
    this.captionPanelEl.createDiv({
      cls: "inkedmark-textpanel-label",
      text: "Caption — searchable text for this block",
    });
    this.captionInput = this.captionPanelEl.createEl("input", {
      cls: "inkedmark-inline-caption",
      type: "text",
      value: this.caption ?? "",
    });
    this.captionInput.placeholder = "Transcription or a few words…";
    this.captionInput.addEventListener("input", () => {
      this.caption = this.captionInput?.value ?? "";
      this.markChanged(false);
    });
    this.captionPanelEl.style.display = this.showCaption ? "" : "none";

    const footer = root.createDiv({ cls: "inkedmark-inline-footer" });
    const hint = footer.createSpan({ cls: "inkedmark-inline-hint" });
    hint.setText(
      Platform.isMobile
        ? "Auto-saved while you write; closing also saves the latest changes."
        : "Auto-saved while you write; closing also saves the latest changes. Cmd/Ctrl+Z undoes.",
    );
    this.saveStatusEl = footer.createSpan({ cls: "inkedmark-inline-save-status" });
    this.saveStatusEl.setText("Auto-save enabled");
    const done = footer.createEl("button", { text: "Done", cls: "mod-cta" });
    done.addEventListener("click", () => this.close());

    activeDocument.addEventListener("visibilitychange", this.onVisibilityChange);

    // Mod+Z / Mod+Shift+Z go through the modal's keymap scope so they win over
    // any global hotkey; unmodified keys (tool letters, Delete) are plain DOM
    // events on the modal — skip modified ones there to avoid double handling.
    this.scope.register(["Mod"], "z", (e) => {
      this.surface?.handleKeyDown(e);
      return false;
    });
    this.scope.register(["Mod", "Shift"], "z", (e) => {
      this.surface?.handleKeyDown(e);
      return false;
    });
    this.modalEl.addEventListener("keydown", (e) => {
      if (e.key === "Escape" || e.metaKey || e.ctrlKey) return;
      this.surface?.handleKeyDown(e);
    });
    this.updateStatus();
  }

  private cancelAutosave(): void {
    window.clearTimeout(this.autosaveTimer);
    this.autosaveTimer = 0;
  }

  private markChanged(inkChanged: boolean): void {
    this.dirty = true;
    if (inkChanged) this.inkDirty = true;
    this.saveRevision += 1;
    this.scheduleAutosave();
  }

  private scheduleAutosave(): void {
    if (this.closing || !this.dirty || this.saveRevision <= this.savedRevision) return;
    window.clearTimeout(this.autosaveTimer);
    this.autosaveTimer = window.setTimeout(() => {
      this.autosaveTimer = 0;
      void this.flushAutosave(false);
    }, INLINE_AUTOSAVE_DEBOUNCE_MS);
    this.saveStatusEl?.setText("Auto-save pending");
  }

  private async flushAutosave(force: boolean): Promise<void> {
    window.clearTimeout(this.autosaveTimer);
    this.autosaveTimer = 0;
    if (!this.dirty || this.saveRevision <= this.savedRevision) return;

    if (this.saveInFlight) {
      this.saveQueued = true;
      await this.saveInFlight;
      return;
    }

    const revision = this.saveRevision;
    this.saveStatusEl?.setText(force ? "Saving…" : "Saving…");
    const inFlight = (async (): Promise<void> => {
      let saved = true;
      let outcomeStatus: InlineInkSaveOutcome["status"];
      const payload = encodeDocument(this.inkDoc);
      const caption = this.caption;
      try {
        const outcome = await this.onSave(
          {
            doc: this.inkDoc,
            payload,
            caption,
          },
          (status) => this.saveStatusEl?.setText(status),
        );
        if (typeof outcome === "object" && outcome !== null) {
          saved = outcome.saved;
          outcomeStatus = outcome.status;
        } else {
          saved = outcome !== false;
        }
      } catch (error) {
        saved = false;
        const message = error instanceof Error ? error.message : String(error);
        new Notice(`inklayer: inline handwriting save failed — ${message}`, 8000);
      }
      if (saved) {
        this.savedRevision = Math.max(this.savedRevision, revision);
        this.failedRevision = -1;
        this.saveStatusEl?.setText(
          outcomeStatus === "recovery"
            ? "Saved to recovery copy"
            : this.saveRevision > this.savedRevision
              ? "Auto-save pending"
              : "Auto-saved",
        );
      } else {
        this.failedRevision = revision;
        this.saveStatusEl?.setText("Auto-save failed");
      }
    })();
    this.saveInFlight = inFlight;
    try {
      await inFlight;
    } finally {
      if (this.saveInFlight === inFlight) this.saveInFlight = null;
    }

    // A later revision may have been created while the host was writing. Drain
    // exactly one latest snapshot instead of starting concurrent vault writes.
    if (
      this.saveQueued ||
      (this.saveRevision > this.savedRevision && this.failedRevision !== this.saveRevision)
    ) {
      this.saveQueued = false;
      await this.flushAutosave(false);
    }
  }

  private async changePageTemplateLock(locked: boolean): Promise<boolean> {
    if (!this.surface) return false;
    if (!locked && strokeCount(this.inkDoc) > 0) {
      const confirmed = await ConfirmModal.confirm(this.app, {
        title: "Unlock paper layout?",
        message:
          "The ruled/grid geometry is anchored to this handwriting. Unlocking allows the template or spacing to move relative to existing ink.",
        cta: "Unlock paper",
      });
      if (!confirmed) return false;
    }
    return this.surface.setPageTemplateLocked(locked);
  }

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

  private toggleCaptionPanel(): void {
    this.showCaption = !this.showCaption;
    if (!this.captionPanelEl) return;
    this.captionPanelEl.style.display = this.showCaption ? "" : "none";
    if (this.showCaption) this.captionInput?.focus();
    this.surface?.layout();
  }

  private updateStatus(): void {
    const engine = providerLabel(this.plugin.settings.recognitionProviderId);
    this.toolbar?.setRecognizeLabel(`Recognize handwriting — ${engine}`);
    const n = this.surface?.strokeCount() ?? 0;
    const zoom = Math.round((this.surface?.zoom ?? 1) * 100);
    this.toolbar?.setStatus(`${n} strokes · ${zoom}%`);
  }

  /**
   * Recognition target (see `InkedMarkPlugin.runRecognition`, which handles
   * consent): transcribe the block's strokes into its caption.
   */
  async recognize(provider: RecognitionProvider, auto = false): Promise<void> {
    const strokes = primaryRegion(this.inkDoc).strokes;
    if (strokes.length === 0) {
      if (!auto) new Notice("inklayer: nothing to recognize yet.");
      return;
    }
    const progress =
      provider.id === MANUAL_PROVIDER_ID
        ? null
        : new Notice("inklayer: recognizing handwriting…", 0);
    try {
      const result = await provider.recognize({
        strokes,
        onProgress: (message) => progress?.setMessage(`inklayer: ${message}`),
      });
        const text = result.text.replace(/\s*\n+\s*/g, " ").trim();
        if (text) {
          this.caption = text;
          if (this.captionInput) this.captionInput.value = text;
          this.markChanged(false);
          // The caption now reflects this ink; a close-time auto pass would only
        // repeat the request.
        this.inkDirty = false;
        if (!this.showCaption) this.toggleCaptionPanel();
        new Notice("inklayer: transcription added as the caption — review and edit it.");
      } else if (!auto) {
        new Notice("inklayer: manual transcription — type the caption in the text panel.");
        if (!this.showCaption) this.toggleCaptionPanel();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`inklayer recognition failed: ${message}`, 8000);
    } finally {
      progress?.hide();
    }
  }

  override onClose(): void {
    this.closing = true;
    window.clearTimeout(this.autosaveTimer);
    this.autosaveTimer = 0;
    activeDocument.removeEventListener("visibilitychange", this.onVisibilityChange);

    // Capture the final immutable payload before teardown. Recognition may add
    // a caption asynchronously, so it remains the only close-time exception.
    let finalSave: Promise<void> | null = null;
    if (this.dirty) {
      // "Recognize automatically": an idle timer makes little sense in a modal
      // session, so the automatic pass runs once on close when the ink changed.
      // `auto` keeps it silent ? no consent prompt, no chatter, and skipped for
      // providers that don't use the network (manual has nothing to add).
      const auto =
        this.inkDirty &&
        this.plugin.settings.autoRecognize &&
        this.plugin.activeProvider().requiresNetwork;
      finalSave = auto
        ? this.plugin.runRecognition(this, true).finally(() => this.flushAutosave(true))
        : this.flushAutosave(true);
    }

    this.surface?.destroy();
    this.surface = null;
    this.toolbar?.destroy();
    this.toolbar = null;
    this.captionPanelEl = null;
    this.captionInput = null;
    this.contentEl.empty();
    if (finalSave) void finalSave;
  }
}
