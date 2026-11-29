import {
  type Editor,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  TFile,
  type ViewState,
  WorkspaceLeaf,
  normalizePath,
} from "obsidian";
import {
  FRONTMATTER_FLAG,
  INK_FILE_SUFFIX,
  SCHEMA_VERSION,
  TROCR_PROVIDER_ID,
  VIEW_TYPE_INK,
} from "./constants";
import { DEFAULT_SETTINGS, InkedMarkSettingTab, type InkedMarkSettings } from "./settings";
import {
  MIN_COMPACT_VIEW_BUTTON_SIZE,
  normalizeCompactTabHeight,
  normalizeCompactViewHeaderHeight,
} from "./model/compact-chrome";
import { ICON_INK_NOTE, ICON_INK_PEN, registerIcons } from "./icons";
import { emptyDocument, ensureDocumentPaper, primaryRegion, type Stroke } from "./model/document";
import {
  buildInkFile,
  decodeDocument,
  encodeDocument,
  rewriteInkFileLinkStickerTargets,
} from "./model/serialize";
import {
  buildInlineBlock,
  findInlineBlockByPayloadOccurrence,
  scanInlineBlocks,
  updateInlineBlockSource,
} from "./model/inline-block";
import type { RecognitionProvider } from "./recognition/provider";
import { createProviderRegistry, resolveProvider } from "./recognition/registry";
import { MANUAL_PROVIDER_ID } from "./recognition/manual";
import { LlmProvider } from "./recognition/llm";
import { TrocrProvider } from "./recognition/trocr";
import { describeLlmTarget, VENDORS } from "./recognition/llm-request";
import { postJson } from "./recognition/http";
import {
  OPENROUTER_CALLBACK_ACTION,
  buildKeyExchangeRequest,
  buildOpenRouterAuthUrl,
  codeChallenge,
  extractOpenRouterKey,
  generateCodeVerifier,
} from "./recognition/openrouter-auth";
import { ConfirmModal } from "./ui/confirm-modal";
import { WhatsNewModal } from "./ui/whats-new-modal";
import { changelogSince, releasedChangelog } from "./changelog";
import { InkView } from "./view/ink-view";
import { registerInkEmbeds } from "./view/embed-processor";
import { InlineInkModal } from "./view/inline-ink-modal";
import { installMobileDrawerOpenGuard } from "./mobile-drawer-gesture";
import {
  capHighlighterOpacity,
  clonePreset,
  normalizePresetList,
  type PenPresetV1,
} from "./ink/presets";
import { PenBoxModal } from "./ui/pen-box-modal";
import { InputReplayModal } from "./ui/input-replay-modal";
import { inputFixtureBaseName, summarizeInput, type InputFixture } from "./input/diagnostics";
import {
  normalizePageColor,
  normalizePageTemplate,
  normalizePageTemplateSpacing,
  type PageTemplate,
} from "./model/page-template";
import { isPrimaryStylusButtonPress } from "./input/stylus-shortcuts";
import { rewriteLinkStickerBacklinks } from "./model/link-sticker";
import { layoutPdfPages } from "./model/pdf-document";
import { configurePdfWorker, PdfDocumentController } from "./pdf/pdf-controller";
import { installMathDelimiterGuard } from "./input/math-delimiter-guard";
import { MathDelimiterRecoveryModal } from "./ui/math-delimiter-recovery-modal";

/** Something that can transcribe its strokes with a provider (ink view, inline editor). */
export interface RecognitionTarget {
  recognize(provider: RecognitionProvider, auto?: boolean): Promise<void>;
  recognizeCurrentPage?(provider: RecognitionProvider, auto?: boolean): Promise<void>;
}
import changelogMd from "../CHANGELOG.md";

export default class InkedMarkPlugin extends Plugin {
  override settings!: InkedMarkSettings;
  readonly providers = createProviderRegistry();

  /**
   * PKCE verifier for an in-flight OpenRouter connect. Kept in memory only —
   * persisting it would sync a secret across devices and leave stale secrets
   * behind on cancel. If Obsidian is evicted mid-flow, the user just clicks
   * Connect again.
   */
  private pendingOpenRouterVerifier: string | null = null;
  private settingTab: InkedMarkSettingTab | null = null;
  private stylusLongPressTimer = 0;
  private stylusLongPressPointerId: number | null = null;
  private suppressNextStylusContextMenu = false;

  /**
   * Whether loadData() found existing plugin data. Distinguishes an update
   * (show "What's new") from a fresh install (nothing is new to the user).
   */
  private hadSavedData = false;

  /**
   * Ink files the user explicitly toggled to the markdown view. Without this,
   * `switchInkLeaves` (on layout-change) would immediately flip a toggled leaf
   * back to the ink view, making the toggle command a no-op.
   */
  private readonly markdownOverride = new Set<string>();
  /** Coalesce double taps / duplicate mobile file-open events for the same PDF. */
  private readonly pdfOpenTasks = new Map<string, Promise<void>>();
  /** Serialize Vault rename rewrites so concurrent Obsidian rename events cannot race. */
  private linkRenameRewriteQueue: Promise<void> = Promise.resolve();

  /** The recognition provider selected in settings (manual in v1). */
  activeProvider(): RecognitionProvider {
    // Synced settings can select the on-device provider on a device that can't
    // run it (mobile webviews); fall back to manual there.
    const id =
      Platform.isMobileApp && this.settings.recognitionProviderId === TROCR_PROVIDER_ID
        ? MANUAL_PROVIDER_ID
        : this.settings.recognitionProviderId;
    return resolveProvider(this.providers, id);
  }

  override async onload(): Promise<void> {
    await this.loadSettings();
    registerIcons();
    if (Platform.isMobileApp) {
      this.register(installMobileDrawerOpenGuard(this.app.workspace));
    }
    if (Platform.isAndroidApp) this.installStylusInlineHandwritingShortcut();

    const llm = new LlmProvider(() => ({
      vendor: this.settings.llmVendor,
      model: this.settings.llmModel,
      // The custom endpoint gets its own key — a cloud vendor key must never
      // be sent to an arbitrary user-configured URL.
      apiKey: VENDORS[this.settings.llmVendor].userEndpoint
        ? this.settings.llmCustomApiKey
        : this.settings.llmApiKey,
      baseUrl: this.settings.llmBaseUrl,
    }));
    this.providers.set(llm.id, llm);

    const trocr = new TrocrProvider(() => ({ size: this.settings.trocrModel }));
    this.providers.set(trocr.id, trocr);

    this.registerView(VIEW_TYPE_INK, (leaf) => new InkView(leaf, this));
    this.registerEditorExtension(installMathDelimiterGuard());
    this.installViewStatePatch();
    registerInkEmbeds(this);

    this.addRibbonIcon(ICON_INK_NOTE, "Create handwriting note", () => {
      void this.createInkNote();
    });

    this.addCommand({
      id: "create-handwriting-note",
      name: "Create handwriting note",
      callback: () => void this.createInkNote(),
    });

    this.addCommand({
      id: "repair-unclosed-display-math",
      name: "Repair unclosed display math",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (!checking) void this.repairUnclosedDisplayMath(view.file);
        return true;
      },
    });

    this.addCommand({
      id: "annotate-pdf-with-mathink",
      name: "Annotate PDF with inklayer",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const eligible = file?.extension.toLowerCase() === "pdf";
        if (eligible && !checking && file) void this.openPdfAnnotation(file);
        return eligible;
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension.toLowerCase() !== "pdf") return;
        menu.addItem((item) => {
          item
            .setTitle("Annotate PDF with inklayer")
            .setIcon(ICON_INK_PEN)
            .onClick(() => void this.openPdfAnnotation(file));
        });
      }),
    );

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file instanceof TFile && file.extension.toLowerCase() === "pdf") {
          void this.openPdfAnnotation(file);
        }
      }),
    );

    // Obsidian rewrites ordinary wiki links on rename, but our sticker targets
    // live inside compressed sidecar metadata and our backlinks use a virtual
    // sticker block anchor. Keep both directions in sync through the Vault API.
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile) || file.path === oldPath) return;
        this.linkRenameRewriteQueue = this.linkRenameRewriteQueue
          .catch(() => undefined)
          .then(() => this.rewriteLinkStickerReferencesAfterRename(file, oldPath))
          .catch((error) => {
            console.error("inklayer: link rewrite after rename failed", error);
          });
      }),
    );

    this.addCommand({
      id: "toggle-canvas-markdown-view",
      name: "Toggle canvas / markdown view",
      checkCallback: (checking) => {
        const view =
          this.app.workspace.getActiveViewOfType(InkView) ??
          this.app.workspace.getActiveViewOfType(MarkdownView);
        const eligible = !!view?.file && (view instanceof InkView || this.isInkFile(view.file));
        if (eligible && !checking && view) void this.toggleView(view.leaf);
        return eligible;
      },
    });

    this.addCommand({
      id: "insert-inline-handwriting",
      name: "Insert inline handwriting",
      editorCallback: (editor: Editor) => this.openInlineHandwriting(editor),
    });

    this.addCommand({
      id: "recognize-all-inline-handwriting-current-file",
      name: "Recognize all inline handwriting in current file",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const eligible = !!view?.file && scanInlineBlocks(view.editor.getValue()).length > 0;
        if (eligible && !checking) void this.recognizeAllInlineHandwritingInCurrentFile();
        return eligible;
      },
    });

    this.addCommand({
      id: "toggle-text-layer",
      name: "Toggle text layer panel",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view && !checking) view.toggleTextPanel();
        return !!view;
      },
    });

    this.addCommand({
      id: "recognize-handwriting",
      name: "Recognize handwriting in this note",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view && !checking) void this.runRecognition(view);
        return !!view;
      },
    });

    this.addCommand({
      id: "recognize-current-page",
      name: "Recognize handwriting on current page",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view && !checking) void this.runRecognition(view, false, "current-page");
        return !!view;
      },
    });

    this.addCommand({
      id: "fit-reset-view",
      name: "Fit / reset view",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view && !checking) view.resetView();
        return !!view;
      },
    });

    this.addCommand({
      id: "zoom-in",
      name: "Zoom in",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view && !checking) view.zoomIn();
        return !!view;
      },
    });

    this.addCommand({
      id: "zoom-out",
      name: "Zoom out",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view && !checking) view.zoomOut();
        return !!view;
      },
    });

    this.addCommand({
      id: "toggle-input-debug-overlay",
      name: "Toggle input debug overlay",
      callback: () => void this.toggleDebugHud(),
    });

    this.addCommand({
      id: "start-input-lab-recording",
      name: "Input Lab: start raw input recording",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(InkView);
        if (view?.isInputLabRecording) return false;
        if (view && !checking && view.startInputLab()) {
          new Notice("inklayer: Input Lab recording started.");
        }
        return !!view;
      },
    });

    this.addCommand({
      id: "stop-input-lab-recording",
      name: "Input Lab: stop and export recording",
      checkCallback: (checking) => {
        const view = this.recordingInputLabView();
        if (!view) return false;
        if (!checking) {
          const fixture = view.stopInputLab();
          if (!fixture) {
            new Notice("inklayer: no Input Lab recording is active.");
          } else {
            void this.exportInputLabFixture(fixture);
          }
        }
        return true;
      },
    });

    this.addCommand({
      id: "open-desktop-replay",
      name: "Input Lab: open Desktop Replay",
      callback: () => new InputReplayModal(this.app, this.settings.penPresets).open(),
    });

    this.addCommand({
      id: "view-changelog",
      name: "View changelog",
      callback: () => new WhatsNewModal(this.app, releasedChangelog(changelogMd), this).open(),
    });

    // Swap the markdown view for the ink view whenever an ink file is shown.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.switchInkLeaves()));
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.syncCompactInkChrome()),
    );
    this.app.workspace.onLayoutReady(() => {
      this.switchInkLeaves();
      window.requestAnimationFrame(() => this.syncCompactInkChrome());
      void this.maybeShowWhatsNew();
    });

    this.settingTab = new InkedMarkSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // Receives the browser redirect at the end of the OpenRouter connect flow.
    this.registerObsidianProtocolHandler(OPENROUTER_CALLBACK_ACTION, (params) => {
      void this.handleOpenRouterCallback(params);
    });
  }

  private async repairUnclosedDisplayMath(file: TFile): Promise<void> {
    const snapshot = await this.app.vault.cachedRead(file);
    new MathDelimiterRecoveryModal(this.app, file, snapshot).open();
  }

  private async rewriteLinkStickerReferencesAfterRename(
    file: TFile,
    oldPath: string,
  ): Promise<void> {
    const newPath = file.path;
    const isMarkdownPath = /\.md$/i.test(oldPath) || /\.md$/i.test(newPath);
    if (!isMarkdownPath) return;
    const isHandwritingPath =
      oldPath.toLowerCase().endsWith(INK_FILE_SUFFIX) ||
      newPath.toLowerCase().endsWith(INK_FILE_SUFFIX);
    const openPaths = new Set<string>([oldPath, newPath]);
    let updatedFiles = 0;

    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_INK)) {
      if (!(leaf.view instanceof InkView) || !leaf.view.file) continue;
      openPaths.add(leaf.view.file.path);
      if (leaf.view.rewriteLinkStickerTargetPath(oldPath, newPath)) updatedFiles += 1;
      if (isHandwritingPath && leaf.view.rewriteHandwritingBacklinks(oldPath, newPath)) {
        updatedFiles += 1;
      }
    }

    // A user can explicitly toggle an .ink.md leaf back to Markdown. Update its
    // editor state instead of racing an active editor with vault.process().
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) continue;
      openPaths.add(view.file.path);
      let next = view.editor.getValue();
      if (isMarkdownPath) {
        next = rewriteInkFileLinkStickerTargets(next, oldPath, newPath, this.settings.paperWidth);
      }
      if (isHandwritingPath) next = rewriteLinkStickerBacklinks(next, oldPath, newPath);
      if (next === view.editor.getValue()) continue;
      view.editor.setValue(next);
      updatedFiles += 1;
    }

    for (const note of this.app.vault.getMarkdownFiles()) {
      if (openPaths.has(note.path)) continue;
      await this.app.vault.process(note, (data) => {
        let next = data;
        if (isMarkdownPath) {
          next = rewriteInkFileLinkStickerTargets(next, oldPath, newPath, this.settings.paperWidth);
        }
        if (isHandwritingPath) next = rewriteLinkStickerBacklinks(next, oldPath, newPath);
        return next;
      });
    }

    if (updatedFiles > 0) {
      new Notice(`inklayer: updated linked sticker references after renaming ${oldPath}.`);
    }
  }
  /** Find the recording view even when the command palette changed active focus. */
  private recordingInputLabView(): InkView | null {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_INK)) {
      if (leaf.view instanceof InkView && leaf.view.isInputLabRecording) return leaf.view;
    }
    return null;
  }

  /**
   * Persist Input Lab output through Obsidian's Vault API. Huawei's Android
   * WebView acknowledges Blob `<a download>` clicks without materializing a
   * file, so a visible vault file is the only deterministic cross-platform
   * export path.
   */
  private async exportInputLabFixture(fixture: InputFixture): Promise<void> {
    try {
      const folder = normalizePath("inklayer Input Lab");
      if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);

      const base = inputFixtureBaseName(fixture);
      let path = "";
      for (let index = 0; ; index++) {
        const suffix = index === 0 ? "" : `-${index}`;
        const candidate = normalizePath(`${folder}/${base}${suffix}.json`);
        if (!this.app.vault.getAbstractFileByPath(candidate)) {
          path = candidate;
          break;
        }
      }

      await this.app.vault.create(path, JSON.stringify(fixture, null, 2));
      const stats = summarizeInput(fixture);
      const save = fixture.metadata.saveDiagnostics;
      new Notice(
        `Input Lab saved to ${path}: ${stats.strokeCount} stroke(s), ${stats.committedSampleCount} samples; dispatch P95 raw/move ${stats.pointerRawUpdateDispatchP95Ms.toFixed(1)}/${stats.pointerMoveDispatchP95Ms.toFixed(1)} ms, handler P95 raw/move ${stats.pointerRawUpdateProcessingP95Ms.toFixed(1)}/${stats.pointerMoveProcessingP95Ms.toFixed(1)} ms; events raw/move ${stats.pointerRawUpdateEventCount}/${stats.pointerMoveEventCount}; serialize P95 ${save?.serializationP95Ms.toFixed(1) ?? "n/a"} ms.`,
        10000,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`inklayer: Input Lab export failed: ${message}`, 10000);
    }
  }

  override onunload(): void {
    // Leaves of VIEW_TYPE_INK are detached automatically by Obsidian.
    activeDocument.body.classList.remove("inkedmark-compact-chrome");
    activeDocument.body.style.removeProperty("--inkedmark-compact-tab-height");
    activeDocument.body.style.removeProperty("--inkedmark-compact-view-header-height");
    activeDocument.body.style.removeProperty("--inkedmark-compact-view-button-size");
  }

  /**
   * Reclaim mobile writing height without changing Obsidian chrome globally:
   * the body marker exists only while the active leaf is a inklayer canvas.
   */
  private syncCompactInkChrome(): void {
    const tabHeight = normalizeCompactTabHeight(this.settings.compactTabHeight);
    const viewHeaderHeight = normalizeCompactViewHeaderHeight(
      this.settings.compactViewHeaderHeight,
    );
    const body = activeDocument.body;
    body.style.setProperty("--inkedmark-compact-tab-height", `${tabHeight}px`);
    body.style.setProperty("--inkedmark-compact-view-header-height", `${viewHeaderHeight}px`);
    body.style.setProperty(
      "--inkedmark-compact-view-button-size",
      `${Math.max(MIN_COMPACT_VIEW_BUTTON_SIZE, viewHeaderHeight - 2)}px`,
    );
    const activeInk = this.app.workspace.getActiveViewOfType(InkView) !== null;
    body.classList.toggle("inkedmark-compact-chrome", activeInk);
  }

  /** Apply settings-tab chrome changes immediately to the active inklayer page. */
  refreshCompactInkChrome(): void {
    this.syncCompactInkChrome();
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<InkedMarkSettings> | null;
    this.hadSavedData = data !== null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    const visualTuningRevision = data !== null ? Number(data.visualTuningRevision) || 0 : 3;
    const needsHighlighterMigration = data !== null && visualTuningRevision < 2;
    const needsGeometryMigration = data !== null && visualTuningRevision < 3;
    if ((Number(data?.inputSafetyRevision) || 0) < 1) {
      // The first raw/prediction experiment exposed non-contact coordinate
      // spikes in Huawei WebView 114. Existing installs must not reopen on the
      // unsafe combination merely because data.json saved those experiment
      // values before this migration shipped.
      this.settings.inputSafetyRevision = 1;
      this.settings.pointerInputMode = "pointermove";
      this.settings.predictedInk = false;
      this.settings.saveDebounceMs = 3000;
    }
    this.settings.penPresets = normalizePresetList(this.settings.penPresets);
    if (needsHighlighterMigration) {
      this.settings.highlighterAlpha = DEFAULT_SETTINGS.highlighterAlpha;
      this.settings.penPresets = capHighlighterOpacity(
        this.settings.penPresets,
        DEFAULT_SETTINGS.highlighterAlpha,
      );
    }
    if (needsGeometryMigration) this.settings.visualTuningRevision = 3;
    this.settings.penBoxDock = this.settings.penBoxDock === "right" ? "right" : "left";
    if (!Number.isFinite(this.settings.penBoxOffsetY)) {
      this.settings.penBoxOffsetY = DEFAULT_SETTINGS.penBoxOffsetY;
    }
    this.settings.eraserSize = Math.min(
      128,
      Math.max(8, Number(this.settings.eraserSize) || DEFAULT_SETTINGS.eraserSize),
    );
    this.settings.paperTemplate = normalizePageTemplate(this.settings.paperTemplate);
    this.settings.paperTemplateSpacing = normalizePageTemplateSpacing(
      this.settings.paperTemplateSpacing,
    );
    this.settings.paperColor = normalizePageColor(this.settings.paperColor, "#ffffff");
    this.settings.compactTabHeight = normalizeCompactTabHeight(this.settings.compactTabHeight);
    this.settings.compactViewHeaderHeight = normalizeCompactViewHeaderHeight(
      this.settings.compactViewHeaderHeight,
    );
    this.settings.wetPreviewScheduling =
      this.settings.wetPreviewScheduling === "frame" ? "frame" : "hybrid";
    this.settings.pointerInputMode =
      this.settings.pointerInputMode === "raw" ? "raw" : "pointermove";
    this.settings.predictedInk = this.settings.predictedInk === true;
    this.settings.predictionDistancePx = Math.min(
      4,
      Math.max(2, Number(this.settings.predictionDistancePx) || 3),
    );
    this.settings.saveDebounceMs = Math.min(
      5000,
      Math.max(500, Math.round(Number(this.settings.saveDebounceMs) || 3000)),
    );
    if (!this.settings.penPresets.some((preset) => preset.id === this.settings.activePresetId)) {
      this.settings.activePresetId = this.settings.penPresets[0].id;
    }
    if (needsHighlighterMigration || needsGeometryMigration) await this.saveSettings();
  }

  async setActivePreset(id: string): Promise<void> {
    if (!this.settings.penPresets.some((preset) => preset.id === id)) return;
    this.settings.activePresetId = id;
    await this.saveSettings();
  }

  async updatePenPreset(preset: PenPresetV1): Promise<void> {
    const index = this.settings.penPresets.findIndex((item) => item.id === preset.id);
    if (index < 0) return;
    this.settings.penPresets[index] = { ...clonePreset(preset), order: index };
    this.settings.activePresetId = preset.id;
    await this.saveSettings();
  }

  async setPenBoxPosition(dock: "left" | "right", offsetY: number): Promise<void> {
    this.settings.penBoxDock = dock;
    this.settings.penBoxOffsetY = Math.max(56, Math.round(offsetY));
    await this.saveSettings();
  }

  async setEraserSize(size: number): Promise<void> {
    this.settings.eraserSize = Math.min(128, Math.max(8, Math.round(size)));
    await this.saveSettings();
  }

  async setPageTemplate(template: PageTemplate, spacing: number): Promise<void> {
    this.settings.paperTemplate = normalizePageTemplate(template);
    this.settings.paperTemplateSpacing = normalizePageTemplateSpacing(spacing);
    await this.saveSettings();
  }

  openPenBoxManager(onChange: () => void): void {
    new PenBoxModal(this, onChange).open();
  }

  /**
   * One-time "What's new" modal after an update. Keyed off `lastSeenVersion`
   * in plugin data — per vault, so a synced vault shows the news once, not
   * once per device. Fresh installs just seed the version silently.
   */
  private async maybeShowWhatsNew(): Promise<void> {
    const current = this.manifest.version;
    const previous = this.settings.lastSeenVersion;
    if (previous === current) return;
    this.settings.lastSeenVersion = current;
    await this.saveSettings();
    if (!this.hadSavedData) return;
    const news = changelogSince(changelogMd, previous || null);
    if (news) new WhatsNewModal(this.app, news, this).open();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /**
   * One-time iPad notice: iPadOS Scribble intercepts fast Pencil strokes before
   * the web view sees them. We can't disable it from a plugin (it's a native
   * system feature), so we point the user at the setting. Shown once, on first
   * ink-note open on an iPad.
   */
  async maybeShowScribbleNotice(): Promise<void> {
    if (!Platform.isIosApp || !Platform.isTablet) return;
    if (this.settings.scribbleNoticeShown) return;
    this.settings.scribbleNoticeShown = true;
    await this.saveSettings();
    new Notice(
      "inklayer tip: if handwriting drops strokes on iPad, turn off " +
        "Settings → Apple Pencil → Scribble. iPadOS intercepts fast Pencil " +
        "strokes before inklayer can see them.",
      0,
    );
  }

  /** Ask once before rendered handwriting leaves the device. */
  private async ensureRecognitionConsent(
    provider: RecognitionProvider,
    auto: boolean,
    description: string,
  ): Promise<boolean> {
    const custom = VENDORS[this.settings.llmVendor].userEndpoint;
    const consented = custom ? this.settings.customConsentGiven : this.settings.cloudConsentGiven;
    if (!provider.requiresNetwork || consented) return true;
    if (auto) return false;
    const destination = describeLlmTarget(this.settings.llmVendor, this.settings.llmBaseUrl);
    const confirmed = await ConfirmModal.confirm(this.app, {
      title: custom ? "Send handwriting to your endpoint?" : "Send handwriting to a cloud service?",
      message:
        `Cloud recognition renders ${description} and sends it to ${destination}` +
        (custom
          ? ". The ink leaves this app for those requests only — where it goes is up to whoever operates that server. "
          : " using your API key. The ink leaves your device for those requests only. ") +
        "This choice is remembered; the manual provider never uses the network.",
      cta: "Send",
    });
    if (!confirmed) return false;
    if (custom) this.settings.customConsentGiven = true;
    else this.settings.cloudConsentGiven = true;
    await this.saveSettings();
    return true;
  }

  /** Run whole-note page-by-page or current-page recognition. */
  async runRecognition(
    target: RecognitionTarget,
    auto = false,
    scope: "note" | "current-page" = "note",
  ): Promise<void> {
    const provider = this.activeProvider();
    const description =
      scope === "current-page"
        ? "the current page as one image"
        : "each page of this note as a separate image";
    if (!(await this.ensureRecognitionConsent(provider, auto, description))) return;
    if (scope === "current-page") {
      await target.recognizeCurrentPage?.(provider, auto);
    } else {
      await target.recognize(provider, auto);
    }
  }

  /** Recognize every inline inklayer block in the active Markdown editor. */
  private async recognizeAllInlineHandwritingInCurrentFile(): Promise<void> {
    const initialView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = initialView?.file;
    if (!initialView || !file) return;
    const blocks = scanInlineBlocks(initialView.editor.getValue()).filter(
      (block) => block.payload !== null,
    );
    if (blocks.length === 0) {
      new Notice("inklayer: no inline handwriting blocks found in this file.");
      return;
    }

    const provider = this.activeProvider();
    if (provider.id === MANUAL_PROVIDER_ID) {
      new Notice(
        "inklayer: batch recognition requires an automatic recognition provider; Manual cannot fill multiple captions unattended.",
        8000,
      );
      return;
    }
    if (
      !(await this.ensureRecognitionConsent(
        provider,
        false,
        `${blocks.length} inline handwriting blocks as separate images`,
      ))
    ) {
      return;
    }

    let recognized = 0;
    let skipped = 0;
    let failed = 0;
    const progress = new Notice(
      `inklayer: recognizing inline handwriting 1/${blocks.length}…`,
      0,
    );
    try {
      for (let index = 0; index < blocks.length; index++) {
        const planned = blocks[index];
        progress.setMessage(
          `inklayer: recognizing inline handwriting ${index + 1}/${blocks.length}…`,
        );
        if (!planned.payload) {
          skipped++;
          continue;
        }

        let strokes: Stroke[];
        try {
          strokes = primaryRegion(decodeDocument(planned.payload)).strokes;
        } catch {
          failed++;
          continue;
        }
        if (strokes.length === 0) {
          skipped++;
          continue;
        }

        try {
          const result = await provider.recognize({
            strokes,
            onProgress: (message) =>
              progress.setMessage(
                `inklayer: inline ${index + 1}/${blocks.length} — ${message}`,
              ),
          });
          const caption = result.text.replace(/\s*\n+\s*/g, " ").trim();
          if (!caption) throw new Error("recognition returned no caption");

          const currentView = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!currentView || currentView.file?.path !== file.path) {
            skipped++;
            continue;
          }
          const currentSource = currentView.editor.getValue();
          const current = findInlineBlockByPayloadOccurrence(
            currentSource,
            planned.payload,
            planned.payloadOccurrence,
          );
          if (!current?.payload) {
            skipped++;
            continue;
          }
          const updatedInner = updateInlineBlockSource(current.source, current.payload, caption);
          currentView.editor.replaceRange(
            updatedInner,
            currentView.editor.offsetToPos(current.innerStart),
            currentView.editor.offsetToPos(current.innerEnd),
          );
          recognized++;
        } catch {
          failed++;
        }
      }
    } finally {
      progress.hide();
    }
    new Notice(
      `inklayer: inline recognition finished — ${recognized} updated, ${skipped} skipped, ${failed} failed.`,
      failed > 0 ? 8000 : 5000,
    );
  }

  private openInlineHandwriting(editor: Editor): void {
    const doc = emptyDocument(this.settings.paperWidth);
    ensureDocumentPaper(
      doc,
      this.settings.paperTemplate,
      this.settings.paperTemplateSpacing,
      this.settings.paperColor,
    );
    const block = buildInlineBlock(encodeDocument(doc));
    const from = editor.getCursor("from");
    editor.replaceSelection(block);
    const to = editor.getCursor("to");
    // Replace through the editor buffer because the file may not have flushed.
    let currentBlock = block;
    new InlineInkModal(this, doc, "", (result) => {
      if (editor.getRange(from, to) !== currentBlock) {
        new Notice("inklayer: the note changed — the drawing was not saved.");
        return false;
      }
      const next = buildInlineBlock(result.payload, result.caption ?? "");
      editor.replaceRange(next, from, to);
      currentBlock = next;
      return true;
    }).open();
  }

  /** Hold vivo Pencil 2s primary barrel button for 550 ms in a Markdown note. */
  private installStylusInlineHandwritingShortcut(): void {
    const clear = (): void => {
      window.clearTimeout(this.stylusLongPressTimer);
      this.stylusLongPressTimer = 0;
      this.stylusLongPressPointerId = null;
    };
    this.registerDomEvent(
      activeDocument,
      "pointerdown",
      (event: PointerEvent) => {
        if (!isPrimaryStylusButtonPress(event.pointerType, event.button, event.buttons)) return;
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return;
        clear();
        this.stylusLongPressPointerId = event.pointerId;
        this.stylusLongPressTimer = window.setTimeout(() => {
          this.stylusLongPressTimer = 0;
          this.stylusLongPressPointerId = null;
          const active = this.app.workspace.getActiveViewOfType(MarkdownView);
          if (!active) return;
          this.suppressNextStylusContextMenu = true;
          window.setTimeout(() => {
            this.suppressNextStylusContextMenu = false;
          }, 1500);
          this.openInlineHandwriting(active.editor);
        }, 550);
      },
      true,
    );
    const release = (event: PointerEvent): void => {
      if (event.pointerId === this.stylusLongPressPointerId) clear();
    };
    this.registerDomEvent(activeDocument, "pointerup", release, true);
    this.registerDomEvent(activeDocument, "pointercancel", release, true);
    this.registerDomEvent(
      activeDocument,
      "contextmenu",
      (event: MouseEvent) => {
        if (!this.suppressNextStylusContextMenu) return;
        this.suppressNextStylusContextMenu = false;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }

  /** Begin the OpenRouter one-click connect: open the approval page in the browser. */
  async startOpenRouterConnect(): Promise<void> {
    // Reuse an in-flight verifier so a second Connect click opens a tab with
    // the SAME challenge — approving either tab then exchanges cleanly.
    const verifier = this.pendingOpenRouterVerifier ?? generateCodeVerifier();
    this.pendingOpenRouterVerifier = verifier;
    window.open(buildOpenRouterAuthUrl(await codeChallenge(verifier)));
  }

  /**
   * Invalidate an in-flight connect. Called when the user edits the vendor or
   * API key in settings, so a stale browser approval can no longer overwrite
   * configuration made after the Connect click.
   */
  cancelOpenRouterConnect(): void {
    this.pendingOpenRouterVerifier = null;
  }

  /** Finish the connect flow: trade the browser-redirect code for a user-scoped API key. */
  async handleOpenRouterCallback(params: Record<string, string>): Promise<void> {
    if (!params.code) {
      new Notice("OpenRouter connection failed — no code returned.");
      return;
    }
    const verifier = this.pendingOpenRouterVerifier;
    if (!verifier) {
      new Notice("No pending OpenRouter connection — open settings and click Connect again.");
      return;
    }
    this.pendingOpenRouterVerifier = null;

    const request = buildKeyExchangeRequest(params.code, verifier);
    let response;
    try {
      response = await postJson(request.url, request.headers, request.body);
    } catch {
      new Notice("Could not reach openrouter.ai — check your connection and try again.");
      return;
    }
    if (response.status < 200 || response.status >= 300) {
      new Notice(`OpenRouter key exchange failed (HTTP ${response.status}).`);
      return;
    }

    let key = "";
    try {
      key = extractOpenRouterKey(response.json);
    } catch {
      // unreadable response body; fall through to the no-key notice
    }
    if (!key) {
      new Notice("OpenRouter returned no API key — try connecting again.");
      return;
    }

    this.settings.llmApiKey = key;
    // Defensive: the vendor dropdown may have changed while the browser was open.
    this.settings.llmVendor = "openrouter";
    await this.saveSettings();
    new Notice("OpenRouter connected.");
    // Refresh the settings tab if it is currently visible.
    if (this.settingTab?.containerEl.isConnected) this.settingTab.refresh();
  }

  /** Turn the input debug overlay on/off everywhere (settings toggle + command). */
  async setDebugHud(enabled: boolean, notify = false): Promise<void> {
    this.settings.debugHud = enabled;
    await this.saveSettings();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_INK)) {
      if (leaf.view instanceof InkView) leaf.view.setDebug(enabled);
    }
    if (notify) new Notice(`inklayer input debug overlay ${enabled ? "on" : "off"}`);
  }

  private async toggleDebugHud(): Promise<void> {
    await this.setDebugHud(!this.settings.debugHud, true);
  }

  // --- Ink-file detection & view switching ----------------------------------

  /**
   * Intercept `WorkspaceLeaf.setViewState` so an ink file *instantiates* as the
   * ink view instead of being opened as markdown and flipped afterwards. The
   * after-the-fact flip (on layout-change) fought Obsidian's navigation history:
   * pressing Back landed on the intermediate markdown state, which we instantly
   * flipped again — eating the Back press. Patching at the state level means no
   * markdown state ever enters history. Same approach as Kanban/Excalidraw;
   * the original method is restored on unload.
   */
  private installViewStatePatch(): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the patched function needs the leaf's `this` AND the plugin instance
    const plugin = this;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- captured to delegate via .call(leaf, ...) and to restore on unload
    const original = WorkspaceLeaf.prototype.setViewState;
    WorkspaceLeaf.prototype.setViewState = function (
      this: WorkspaceLeaf,
      viewState: ViewState,
      eState?: unknown,
    ) {
      if (viewState.type === "markdown") {
        const path = viewState.state?.file;
        if (typeof path === "string" && !plugin.markdownOverride.has(path)) {
          const file = plugin.app.vault.getAbstractFileByPath(path);
          if (file instanceof TFile && plugin.isInkFile(file)) {
            viewState = { ...viewState, type: VIEW_TYPE_INK };
          }
        }
      }
      return original.call(this, viewState, eState);
    };
    this.register(() => {
      WorkspaceLeaf.prototype.setViewState = original;
    });
  }

  isInkFile(file: TFile): boolean {
    if (file.extension !== "md") return false;
    if (file.name.endsWith(INK_FILE_SUFFIX)) return true;
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return !!frontmatter && frontmatter[FRONTMATTER_FLAG] === true;
  }

  private activeFile(leaf: WorkspaceLeaf | null): TFile | null {
    const view = leaf?.view;
    if (view instanceof MarkdownView || view instanceof InkView) return view.file;
    return null;
  }

  private switchInkLeaves(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) continue;
      if (!this.isInkFile(view.file)) continue;
      if (this.markdownOverride.has(view.file.path)) continue;
      void this.setLeafViewType(leaf, VIEW_TYPE_INK, view.file);
    }
  }

  private async setLeafViewType(leaf: WorkspaceLeaf, type: string, file: TFile): Promise<void> {
    const existing = leaf.getViewState();
    await leaf.setViewState({
      ...existing,
      type,
      state: { ...existing.state, file: file.path, mode: "source" },
      active: existing.active,
    });
    this.syncCompactInkChrome();
  }

  private async toggleView(leaf: WorkspaceLeaf): Promise<void> {
    const file = this.activeFile(leaf);
    if (!file) return;
    const toMarkdown = leaf.view instanceof InkView;
    if (toMarkdown) this.markdownOverride.add(file.path);
    else this.markdownOverride.delete(file.path);
    await this.setLeafViewType(leaf, toMarkdown ? "markdown" : VIEW_TYPE_INK, file);
  }

  // --- New note -------------------------------------------------------------

  private async createInkNote(): Promise<void> {
    const path = await this.uniqueInkPath();
    const basename = path.slice(path.lastIndexOf("/") + 1, -INK_FILE_SUFFIX.length);
    const created = new Date().toISOString();
    const body =
      `---\n` +
      `${FRONTMATTER_FLAG}: true\n` +
      `inkedmark-version: ${SCHEMA_VERSION}\n` +
      `created: ${created}\n` +
      `modified: ${created}\n` +
      `---\n\n` +
      `# ${basename}\n`;
    const doc = emptyDocument(this.settings.paperWidth);
    ensureDocumentPaper(
      doc,
      this.settings.paperTemplate,
      this.settings.paperTemplateSpacing,
      this.settings.paperColor,
    );
    const content = buildInkFile(body, doc);

    const file = await this.app.vault.create(path, content);
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE_INK, state: { file: file.path }, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Create or reopen the non-destructive inklayer sidecar for a source PDF. */
  private openPdfAnnotation(pdfFile: TFile): Promise<void> {
    const pending = this.pdfOpenTasks.get(pdfFile.path);
    if (pending) return pending;
    const task = this.openPdfAnnotationOnce(pdfFile).finally(() => {
      if (this.pdfOpenTasks.get(pdfFile.path) === task) this.pdfOpenTasks.delete(pdfFile.path);
    });
    this.pdfOpenTasks.set(pdfFile.path, task);
    return task;
  }

  private async openPdfAnnotationOnce(pdfFile: TFile): Promise<void> {
    if (pdfFile.extension.toLowerCase() !== "pdf") return;
    const folderPrefix =
      pdfFile.parent?.path && pdfFile.parent.path !== "/" ? `${pdfFile.parent.path}/` : "";
    const preferredPath = normalizePath(`${folderPrefix}${pdfFile.name}${INK_FILE_SUFFIX}`);
    const fallbackPath = normalizePath(`${folderPrefix}${pdfFile.name}.mathink${INK_FILE_SUFFIX}`);
    const sidecar = this.findPdfSidecar(pdfFile, preferredPath, fallbackPath);
    if (sidecar) {
      await this.openInkFile(sidecar);
      return;
    }

    const progress = new Notice("inklayer: reading PDF page geometry…", 0);
    let controller: PdfDocumentController | null = null;
    try {
      await configurePdfWorker(this.app, this.manifest.id);
      controller = await PdfDocumentController.open(this.app, pdfFile);
      const layout = layoutPdfPages(controller.source);
      const doc = emptyDocument(layout.width);
      doc.view.width = layout.width;
      doc.pdf = controller.source;
      ensureDocumentPaper(doc, "plain", this.settings.paperTemplateSpacing, "theme");
      const created = new Date().toISOString();
      const body =
        `---\n` +
        `${FRONTMATTER_FLAG}: true\n` +
        `inkedmark-version: ${SCHEMA_VERSION}\n` +
        `inkedmark-mode: pdf\n` +
        `source: ${JSON.stringify(`[[${pdfFile.path}]]`)}\n` +
        `created: ${created}\n` +
        `modified: ${created}\n` +
        `---\n\n` +
        `# ${pdfFile.basename} — PDF annotations\n`;
      const preferredEntry = this.app.vault.getAbstractFileByPath(preferredPath);
      const path = preferredEntry ? fallbackPath : preferredPath;
      const occupied = this.app.vault.getAbstractFileByPath(path);
      if (occupied) {
        throw new Error(`the deterministic annotation path is already occupied: ${path}`);
      }
      const createdSidecar = await this.app.vault.create(path, buildInkFile(body, doc));
      progress.setMessage(
        `inklayer: mapped ${controller.source.pages.length} PDF pages with their real dimensions.`,
      );
      await this.openInkFile(createdSidecar);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("inklayer: failed to open PDF annotation mode", error);
      new Notice(`inklayer: could not prepare this PDF — ${message}`, 10000);
    } finally {
      controller?.destroy();
      progress.hide();
    }
  }

  /** Resolve the one existing annotation by deterministic name or source frontmatter. */
  private findPdfSidecar(
    pdfFile: TFile,
    preferredPath: string,
    fallbackPath: string,
  ): TFile | null {
    const preferred = this.app.vault.getAbstractFileByPath(preferredPath);
    if (preferred instanceof TFile && this.isInkFile(preferred)) return preferred;
    const fallback = this.app.vault.getAbstractFileByPath(fallbackPath);
    if (fallback instanceof TFile && this.isInkFile(fallback)) return fallback;
    const candidates = this.app.vault
      .getMarkdownFiles()
      .filter((file) => {
        if (!this.isInkFile(file)) return false;
        const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const source = frontmatter?.source;
        if (typeof source !== "string") return false;
        const wikiLink = /^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]$/.exec(source.trim());
        const linkPath = wikiLink?.[1] ?? source.trim();
        const resolved = this.app.metadataCache.getFirstLinkpathDest(linkPath, file.path);
        return resolved?.path === pdfFile.path || normalizePath(linkPath) === pdfFile.path;
      })
      .sort((left, right) => left.path.localeCompare(right.path));
    if (candidates.length > 1) {
      new Notice(
        `inklayer: found ${candidates.length} annotations for this PDF; opening ${candidates[0].name}.`,
        8000,
      );
    }
    return candidates[0] ?? null;
  }

  private async openInkFile(file: TFile): Promise<void> {
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.setViewState({ type: VIEW_TYPE_INK, state: { file: file.path }, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  private async uniqueInkPath(): Promise<string> {
    const activeFile = this.app.workspace.getActiveFile();
    const folder =
      activeFile?.parent?.path && activeFile.parent.path !== "/" ? activeFile.parent.path : "";
    const base = "Handwriting note";
    for (let i = 0; ; i++) {
      const name = i === 0 ? `${base}${INK_FILE_SUFFIX}` : `${base} ${i}${INK_FILE_SUFFIX}`;
      const path = normalizePath(folder ? `${folder}/${name}` : name);
      if (!this.app.vault.getAbstractFileByPath(path)) return path;
    }
  }
}
