/**
 * Toolbar DOM, shared by the ink view and the inline-block editor modal.
 *
 * Pen / highlighter / eraser / select, a floating Pen Box, pressure,
 * undo/redo/clear, zoom, and (for ink notes only) text-layer / recognition.
 */

import { setIcon } from "obsidian";
import { resolveHighlighterColor } from "../canvas/ink-color";
import { DEFAULT_ERASER_SIZE } from "../constants";
import type { PenPresetV1 } from "../ink/presets";
import {
  PAPER_WIDTH_PRESETS,
  isPaperWidthPreset,
  normalizePaperWidth,
} from "../model/paper-layout";
import type { FreehandConfigV1, PressureConfigV1 } from "../model/stroke-style";
import { formatThicknessMm, sliderToThickness, thicknessToSlider } from "../model/pen-thickness";
import {
  DEFAULT_PAGE_TEMPLATE,
  DEFAULT_PAGE_TEMPLATE_SPACING,
  MAX_PAGE_TEMPLATE_SPACING,
  MIN_PAGE_TEMPLATE_SPACING,
  PAPER_COLOR_PRESETS,
  normalizePageColor,
  type PageColor,
  type PageTemplate,
  type PageTemplateConfigV1,
} from "../model/page-template";

/** Tools selectable in the toolbar. Only pen/highlighter produce strokes. */
export type ActiveTool = "pen" | "highlighter" | "eraser" | "select";
export type SelectionShape = "rectangle" | "freehand";
export type PenBoxDock = "left" | "right";

export interface ToolbarState {
  tool: ActiveTool;
  color: string;
  size: number;
  /** Eraser diameter in screen/CSS pixels. */
  eraserSize: number;
  pressureEnabled: boolean;
  opacity: number;
  pressure: PressureConfigV1;
  freehand: FreehandConfigV1;
  /** Null when the user changed an individual legacy swatch/size control. */
  activePresetId: string | null;
}

export interface ToolbarCallbacks {
  onToolChange(tool: ActiveTool): void;
  onColorChange(color: string): void;
  onSizeChange(size: number): void;
  onEraserSizeChange?(size: number): void;
  onEraserSizeCommit?(size: number): void;
  onSelectionShapeChange?(shape: SelectionShape): void;
  onSelectionColorChange?(color: string): void;
  onSelectionScale?(factor: number): void;
  onSelectionThicknessScale?(factor: number): void;
  onCreateLinkSticker?(): void;
  onCopySelectionLink?(): void;
  onDeleteSelection?(): void;
  onInsertImage?(): void;
  onPressureToggle(enabled: boolean): void;
  onPresetSelect?(preset: PenPresetV1): void;
  onPresetUpdate?(preset: PenPresetV1): void;
  onPenBoxPositionChange?(dock: PenBoxDock, offsetY: number): void;
  onPageTemplateChange?(template: PageTemplate, spacing: number): void;
  onPageColorChange?(color: PageColor): void;
  onPaperWidthChange?(width: number): boolean | Promise<boolean>;
  onPageTemplateLockChange?(locked: boolean): boolean | Promise<boolean>;
  onToggleDocumentOverview?(): void;
  onManagePresets?(): void;
  onUndo(): void;
  onRedo(): void;
  onClear(): void;
  onZoomIn(): void;
  onZoomOut(): void;
  onZoomReset(): void;
  onToggleText(): void;
  onRecognize(): void;
  onRecognizeCurrentPage?(): void;
}

export interface ToolbarOptions {
  /** Show the text-layer / recognize buttons (ink notes only). Default true. */
  textTools?: boolean;
  presets?: readonly PenPresetV1[];
  penBoxDock?: PenBoxDock;
  penBoxOffsetY?: number;
  pageTemplate?: PageTemplate;
  pageTemplateSpacing?: number;
  pageTemplateLocked?: boolean;
  pageColor?: PageColor;
  paperWidth?: number;
  /** The source PDF owns every page's geometry and visual background. */
  pdfMode?: boolean;
  /** Preserve every tool while using smaller controls in constrained editors. */
  compact?: boolean;
}

export class Toolbar {
  private readonly root: HTMLElement;
  private readonly stripEl: HTMLElement;
  private readonly toolButtons = new Map<ActiveTool, HTMLButtonElement>();
  private readonly presetButtons = new Map<string, HTMLButtonElement>();
  private penBoxEl: HTMLElement | null = null;
  private penBoxExpanded = false;
  private presetEditorId: string | null = null;
  private penBoxDock: PenBoxDock;
  private penBoxOffsetY: number;
  private suppressPenBoxClick = false;
  private presets: PenPresetV1[];
  private pressureButton!: HTMLButtonElement;
  private overviewButton: HTMLButtonElement | null = null;
  private recognizeButton: HTMLButtonElement | null = null;
  private recognizeCurrentPageButton: HTMLButtonElement | null = null;
  private statusEl!: HTMLElement;
  private eraserEditorEl: HTMLElement | null = null;
  private linkEditorEl: HTMLElement | null = null;
  private selectEditorEl: HTMLElement | null = null;
  private selectionShape: SelectionShape = "rectangle";
  private selectionCount = 0;
  private pageTemplatePanelEl: HTMLElement | null = null;
  private pageTemplate: PageTemplate;
  private pageTemplateSpacing: number;
  private pageTemplateLocked: boolean;
  private pageColor: PageColor;
  private paperWidth: number;
  private readonly pdfMode: boolean;
  private readonly pageTemplateButtons = new Map<PageTemplate, HTMLButtonElement>();
  private pageTemplateSlider: HTMLInputElement | null = null;
  private pageTemplateSpacingValue: HTMLElement | null = null;
  private pageTemplateLockButton: HTMLButtonElement | null = null;
  private readonly pageColorButtons = new Map<PageColor, HTMLButtonElement>();
  private readonly paperWidthButtons = new Map<number, HTMLButtonElement>();
  private penBoxResizeObserver: ResizeObserver | null = null;
  private openPopoverEl: HTMLElement | null = null;
  private openPopoverAnchor: HTMLElement | null = null;
  private readonly handleViewportChange = (): void => {
    window.requestAnimationFrame(() => {
      this.clampPenBoxToHost();
      this.positionOpenPopover();
    });
  };

  constructor(
    container: HTMLElement,
    private readonly palette: readonly string[],
    private state: ToolbarState,
    private readonly callbacks: ToolbarCallbacks,
    private readonly options: ToolbarOptions = {},
  ) {
    this.presets = [...(options.presets ?? [])];
    this.penBoxDock = options.penBoxDock ?? "left";
    this.penBoxOffsetY = options.penBoxOffsetY ?? 160;
    this.pageTemplate = options.pageTemplate ?? DEFAULT_PAGE_TEMPLATE;
    this.pageTemplateSpacing = options.pageTemplateSpacing ?? DEFAULT_PAGE_TEMPLATE_SPACING;
    this.pageTemplateLocked = options.pageTemplateLocked ?? false;
    this.pageColor = options.pageColor ?? "theme";
    this.paperWidth = normalizePaperWidth(options.paperWidth);
    this.pdfMode = options.pdfMode === true;
    this.root = container.createDiv({ cls: "inkedmark-toolbar" });
    this.root.toggleClass("inkedmark-toolbar-compact", options.compact === true);
    this.root.toggleClass("inkedmark-toolbar-pdf", this.pdfMode);
    this.stripEl = this.root.createDiv({ cls: "inkedmark-toolbar-scroll" });
    this.stripEl.addEventListener("scroll", this.handleViewportChange, { passive: true });
    this.build();
    this.syncActive();
    window.addEventListener("resize", this.handleViewportChange, { passive: true });
    window.visualViewport?.addEventListener("resize", this.handleViewportChange, { passive: true });
    window.visualViewport?.addEventListener("scroll", this.handleViewportChange, { passive: true });
    if (typeof ResizeObserver !== "undefined") {
      this.penBoxResizeObserver = new ResizeObserver(this.handleViewportChange);
      this.penBoxResizeObserver.observe(container);
    }
  }

  private build(): void {
    this.addToolButton("pen", "pencil", "Pen (P)");
    this.addToolButton("highlighter", "highlighter", "Highlighter (H)");
    this.addToolButton("eraser", "eraser", "Eraser (E)");
    this.addToolButton("select", "box-select", "Select (V)");
    if (this.callbacks.onInsertImage) {
      this.iconButton("image-plus", "Insert image", () => this.callbacks.onInsertImage?.());
    }
    if (this.callbacks.onCreateLinkSticker) {
      this.iconButton("link-2", "Create link sticker", () =>
        this.callbacks.onCreateLinkSticker?.(),
      );
    }
    this.buildLinkControl();
    this.addSeparator();

    this.buildPageTemplateControl();
    if (this.callbacks.onToggleDocumentOverview) {
      this.overviewButton = this.iconButton("panel-right-open", "文档概览", () =>
        this.callbacks.onToggleDocumentOverview?.(),
      );
    }
    this.addSeparator();

    if (this.presets.length > 0) {
      this.penBoxEl = this.root.createDiv({ cls: "inkedmark-pen-box" });
      this.buildPenBox();
    }

    this.pressureButton = this.iconButton("gauge", "Toggle pressure", () => {
      this.state.pressureEnabled = !this.state.pressureEnabled;
      this.state.pressure.enabled = this.state.pressureEnabled;
      this.state.activePresetId = null;
      this.callbacks.onPressureToggle(this.state.pressureEnabled);
      this.syncActive();
    });

    this.iconButton("undo-2", "Undo (Cmd/Ctrl+Z)", () => this.callbacks.onUndo());
    this.iconButton("redo-2", "Redo (Cmd/Ctrl+Shift+Z)", () => this.callbacks.onRedo());
    this.iconButton("trash-2", "Clear", () => this.callbacks.onClear());
    this.addSeparator();

    this.iconButton("zoom-out", "Zoom out", () => this.callbacks.onZoomOut());
    this.iconButton("maximize", "Fit / reset view", () => this.callbacks.onZoomReset());
    this.iconButton("zoom-in", "Zoom in", () => this.callbacks.onZoomIn());
    if (this.options.textTools !== false) {
      this.addSeparator();
      this.iconButton("file-text", "Text layer (transcription)", () =>
        this.callbacks.onToggleText(),
      );
      if (this.callbacks.onRecognizeCurrentPage) {
        this.recognizeCurrentPageButton = this.iconButton(
          "scan-line",
          "Recognize current page",
          () => this.callbacks.onRecognizeCurrentPage?.(),
        );
      }
      this.recognizeButton = this.iconButton("scan-text", "Recognize entire note", () =>
        this.callbacks.onRecognize(),
      );
    }

    // Right-aligned build/diagnostics readout (pushed right via margin-left:auto).
    this.statusEl = this.stripEl.createSpan({ cls: "inkedmark-status" });
  }

  /** Set the right-aligned status text (build id, stroke count, …). */
  setStatus(text: string): void {
    this.statusEl.setText(text);
  }

  /** Update the recognize button's tooltip (shows the active engine). */
  setRecognizeLabel(label: string): void {
    this.recognizeButton?.setAttribute("aria-label", label);
  }

  /** Update both page and whole-note recognition tooltips. */
  setRecognitionLabels(engine: string): void {
    this.recognizeCurrentPageButton?.setAttribute(
      "aria-label",
      `Recognize current page — ${engine}`,
    );
    this.recognizeButton?.setAttribute("aria-label", `Recognize entire note — ${engine}`);
  }

  setDocumentOverviewOpen(open: boolean): void {
    this.root.toggleClass("is-document-overview-open", open);
    this.overviewButton?.toggleClass("is-active", open);
    this.overviewButton?.setAttribute("aria-expanded", String(open));
  }

  private addToolButton(tool: ActiveTool, icon: string, label: string): void {
    const button = this.iconButton(icon, label, () => {
      if (tool === "eraser" && this.state.tool === "eraser") {
        this.toggleEraserEditor(button);
        return;
      }
      if (tool === "select" && this.state.tool === "select") {
        this.toggleSelectEditor(button);
        return;
      }
      if (tool === "select" || tool === "eraser") this.closeOtherAdjustmentPanels(tool);
      this.state.tool = tool;
      this.state.activePresetId = null;
      this.closeEraserEditor();
      if (tool !== "select") this.closeSelectEditor();
      this.callbacks.onToolChange(tool);
      this.syncActive();
    });
    this.toolButtons.set(tool, button);
  }

  private addPresetButton(parent: HTMLElement, preset: PenPresetV1): void {
    const button = parent.createEl("button", { cls: "inkedmark-preset" });
    button.setCssProps({
      "--inkedmark-preset-color": resolveHighlighterColor(preset.style.color, preset.style.tool),
    });
    const icon = button.createSpan({ cls: "inkedmark-preset-icon" });
    setIcon(
      icon,
      preset.style.tool === "eraser"
        ? "eraser"
        : preset.style.tool === "highlighter"
          ? "highlighter"
          : "pen-tool",
    );
    button.createSpan({
      cls: "inkedmark-preset-size",
      text:
        preset.style.tool === "eraser"
          ? formatPenSize(preset.style.size)
          : formatThicknessMm(preset.style.size).replace(" mm", ""),
    });
    button.setAttribute(
      "aria-label",
      `${preset.name}, ${preset.style.tool === "eraser" ? `${formatPenSize(preset.style.size)} pixels` : formatThicknessMm(preset.style.size)}. Select; tap again to adjust.`,
    );
    button.addEventListener("click", () => {
      if (this.state.activePresetId === preset.id) {
        this.presetEditorId = this.presetEditorId === preset.id ? null : preset.id;
        this.buildPenBox();
        this.syncActive();
        return;
      }
      applyPresetToToolbarState(this.state, preset);
      this.presetEditorId = null;
      this.callbacks.onPresetSelect?.(preset);
      this.syncActive();
    });
    this.presetButtons.set(preset.id, button);
  }

  private buildPenBox(): void {
    if (!this.penBoxEl) return;
    this.penBoxEl.empty();
    this.presetButtons.clear();
    this.penBoxEl.toggleClass("is-expanded", this.penBoxExpanded);
    this.applyPenBoxPosition();

    const toggle = this.penBoxEl.createEl("button", { cls: "inkedmark-pen-box-toggle" });
    setIcon(toggle, this.penBoxExpanded ? "chevron-down" : "pencil-ruler");
    toggle.createSpan({ cls: "inkedmark-pen-box-toggle-count", text: String(this.presets.length) });
    toggle.setAttribute("aria-expanded", String(this.penBoxExpanded));
    toggle.setAttribute("aria-label", this.penBoxExpanded ? "Close Pen Box" : "Open Pen Box");
    toggle.setAttribute("title", "Drag to move · release near an edge to dock");
    toggle.addEventListener("pointerdown", (event) => this.beginPenBoxDrag(event));
    toggle.addEventListener("click", () => {
      if (this.suppressPenBoxClick) {
        this.suppressPenBoxClick = false;
        return;
      }
      const opening = !this.penBoxExpanded;
      this.penBoxExpanded = opening;
      if (!this.penBoxExpanded) this.presetEditorId = null;
      this.buildPenBox();
      this.syncActive();
    });

    const panel = this.penBoxEl.createDiv({ cls: "inkedmark-pen-box-panel" });
    panel.setAttribute("aria-hidden", String(!this.penBoxExpanded));
    const shelf = panel.createDiv({ cls: "inkedmark-pen-box-shelf" });
    for (const preset of this.presets) this.addPresetButton(shelf, preset);

    const manage = panel.createEl("button", { cls: "inkedmark-preset-manage" });
    setIcon(manage, "settings-2");
    manage.setAttribute("aria-label", "Manage pen presets");
    manage.addEventListener("click", () => this.callbacks.onManagePresets?.());

    const editedPreset = this.presets.find((preset) => preset.id === this.presetEditorId);
    if (this.penBoxExpanded && editedPreset) this.buildPresetEditor(editedPreset);

    window.requestAnimationFrame(() => this.clampPenBoxToHost());
  }

  private beginPenBoxDrag(event: PointerEvent): void {
    if (!this.penBoxEl || event.button !== 0) return;
    const toggle = event.currentTarget as HTMLButtonElement;
    const host = this.root.parentElement;
    if (!host) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const hostRect = host.getBoundingClientRect();
    const penBoxRect = this.penBoxEl.getBoundingClientRect();
    const startTop = penBoxRect.top - hostRect.top;
    const bounds = this.penBoxTopBounds(hostRect, toggle.offsetHeight);
    let dragging = false;

    const move = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!dragging && Math.hypot(dx, dy) < 5) return;
      dragging = true;
      this.penBoxEl?.addClass("is-dragging");
      this.penBoxOffsetY = clamp(startTop + dy, bounds.minTop, bounds.maxTop);
      if (this.penBoxEl) {
        this.penBoxEl.setCssProps({
          top: `${this.penBoxOffsetY}px`,
          left: `${clamp(moveEvent.clientX - hostRect.left - 25, 8, hostRect.width - 58)}px`,
          right: "auto",
        });
      }
    };

    const finish = (upEvent: PointerEvent): void => {
      toggle.removeEventListener("pointermove", move);
      toggle.removeEventListener("pointerup", finish);
      toggle.removeEventListener("pointercancel", finish);
      if (!dragging) return;
      this.suppressPenBoxClick = true;
      this.penBoxDock = upEvent.clientX - hostRect.left < hostRect.width / 2 ? "left" : "right";
      this.penBoxEl?.removeClass("is-dragging");
      this.applyPenBoxPosition();
      this.clampPenBoxToHost();
      this.callbacks.onPenBoxPositionChange?.(this.penBoxDock, Math.round(this.penBoxOffsetY));
    };

    toggle.setPointerCapture(event.pointerId);
    toggle.addEventListener("pointermove", move);
    toggle.addEventListener("pointerup", finish);
    toggle.addEventListener("pointercancel", finish);
  }

  private applyPenBoxPosition(): void {
    if (!this.penBoxEl) return;
    this.penBoxEl.toggleClass("is-docked-left", this.penBoxDock === "left");
    this.penBoxEl.toggleClass("is-docked-right", this.penBoxDock === "right");
    this.penBoxEl.setCssProps({ top: `${Math.max(8, this.penBoxOffsetY)}px` });
    this.penBoxEl.style.removeProperty("left");
    this.penBoxEl.style.removeProperty("right");
  }

  private clampPenBoxToHost(): void {
    if (!this.penBoxEl) return;
    const host = this.root.parentElement;
    if (!host) return;
    const toggle = this.penBoxEl.querySelector<HTMLElement>(".inkedmark-pen-box-toggle");
    const toggleHeight = toggle?.offsetHeight ?? 50;
    const bounds = this.penBoxTopBounds(host.getBoundingClientRect(), toggleHeight);
    this.penBoxOffsetY = clamp(this.penBoxOffsetY, bounds.minTop, bounds.maxTop);
    this.penBoxEl.style.top = `${this.penBoxOffsetY}px`;
    const panelHeight = Math.max(72, bounds.visibleBottom - this.penBoxOffsetY - toggleHeight - 24);
    this.penBoxEl.style.setProperty("--inkedmark-pen-box-panel-max-height", `${panelHeight}px`);
  }

  private penBoxTopBounds(
    hostRect: DOMRect,
    toggleHeight: number,
  ): { minTop: number; maxTop: number; visibleBottom: number } {
    const viewport = window.visualViewport;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
    const visibleTop = Math.max(hostRect.top, viewportTop);
    const visibleBottom = Math.min(hostRect.bottom, viewportBottom) - hostRect.top;
    const minTop = Math.max(this.root.offsetHeight + 16, visibleTop - hostRect.top + 8);
    const minimumPanelSpace = this.penBoxExpanded ? 96 : 0;
    const maxTop = Math.max(minTop, visibleBottom - toggleHeight - minimumPanelSpace - 16);
    return { minTop, maxTop, visibleBottom };
  }

  private buildPresetEditor(preset: PenPresetV1): void {
    if (!this.penBoxEl) return;
    const editor = this.penBoxEl.createDiv({ cls: "inkedmark-preset-editor" });
    editor.setAttribute("aria-label", `Adjust ${preset.name}`);

    const heading = editor.createDiv({ cls: "inkedmark-preset-editor-heading" });
    heading.createSpan({ text: preset.style.tool === "eraser" ? "Current eraser" : "Current pen" });
    const close = heading.createEl("button");
    setIcon(close, "x");
    close.setAttribute("aria-label", "Close pen adjustments");
    close.addEventListener("click", () => {
      this.presetEditorId = null;
      this.buildPenBox();
      this.syncActive();
    });

    if (preset.style.tool !== "eraser") {
      const colorRow = editor.createDiv({ cls: "inkedmark-preset-editor-row" });
      colorRow.createSpan({ cls: "inkedmark-preset-editor-label", text: "Color" });
      const colorInput = colorRow.createEl("input", { type: "color" });
      colorInput.value = normalizeColorInput(
        resolveHighlighterColor(preset.style.color, preset.style.tool),
      );
      colorInput.setAttribute("aria-label", "Pen color");
      colorInput.addEventListener("input", () =>
        this.previewPreset(preset.id, { color: colorInput.value }),
      );
      colorInput.addEventListener("change", () => this.commitPreset(preset.id));

      const palette = editor.createDiv({ cls: "inkedmark-preset-editor-palette" });
      for (const color of this.palette) {
        const swatch = palette.createEl("button", { cls: "inkedmark-preset-editor-swatch" });
        swatch.style.background = resolveHighlighterColor(color, preset.style.tool);
        swatch.setAttribute("aria-label", `Set pen color to ${color}`);
        swatch.addEventListener("click", () => {
          colorInput.value = normalizeColorInput(resolveHighlighterColor(color, preset.style.tool));
          this.previewPreset(preset.id, { color });
          this.commitPreset(preset.id);
        });
      }
    }

    const sizeRow = editor.createDiv({ cls: "inkedmark-preset-editor-row" });
    sizeRow.createSpan({
      cls: "inkedmark-preset-editor-label",
      text: preset.style.tool === "eraser" ? "Diameter" : "Thickness",
    });
    const sizeValue = sizeRow.createSpan({
      cls: "inkedmark-preset-editor-value",
      text:
        preset.style.tool === "eraser"
          ? `${formatPenSize(preset.style.size)} px`
          : formatThicknessMm(preset.style.size),
    });
    const slider = editor.createEl("input", { cls: "inkedmark-preset-size-slider", type: "range" });
    ignoreObsidianSwipe(slider);
    slider.min = preset.style.tool === "eraser" ? "8" : "0";
    slider.max = preset.style.tool === "eraser" ? "128" : "1000";
    slider.step = "1";
    slider.value = String(
      preset.style.tool === "eraser"
        ? preset.style.size
        : thicknessToSlider(preset.style.size, preset.style.tool),
    );
    slider.setAttribute("aria-label", "Pen thickness");
    slider.addEventListener("input", () => {
      const size =
        preset.style.tool === "eraser"
          ? Number(slider.value)
          : sliderToThickness(Number(slider.value), preset.style.tool);
      sizeValue.setText(
        preset.style.tool === "eraser" ? `${formatPenSize(size)} px` : formatThicknessMm(size),
      );
      this.previewPreset(preset.id, { size });
    });
    slider.addEventListener("change", () => this.commitPreset(preset.id));
  }

  private previewPreset(id: string, change: { color?: string; size?: number }): void {
    const index = this.presets.findIndex((preset) => preset.id === id);
    if (index < 0) return;
    const current = this.presets[index];
    const next: PenPresetV1 = { ...current, style: { ...current.style, ...change } };
    this.presets[index] = next;
    if (this.state.activePresetId === id) {
      applyPresetToToolbarState(this.state, next);
      if (change.color !== undefined) this.callbacks.onColorChange(change.color);
      if (change.size !== undefined) {
        if (next.style.tool === "eraser") this.callbacks.onEraserSizeChange?.(change.size);
        else this.callbacks.onSizeChange(change.size);
      }
    }
    const button = this.presetButtons.get(id);
    button?.setCssProps({
      "--inkedmark-preset-color": resolveHighlighterColor(next.style.color, next.style.tool),
    });
    button
      ?.querySelector<HTMLElement>(".inkedmark-preset-size")
      ?.setText(
        next.style.tool === "eraser"
          ? formatPenSize(next.style.size)
          : formatThicknessMm(next.style.size).replace(" mm", ""),
      );
    this.syncActive();
  }

  private commitPreset(id: string): void {
    const preset = this.presets.find((item) => item.id === id);
    if (preset) this.callbacks.onPresetUpdate?.(preset);
  }

  private buildLinkControl(): void {
    if (!this.callbacks.onCreateLinkSticker && !this.callbacks.onCopySelectionLink) return;
    const control = this.stripEl.createDiv({ cls: "inkedmark-link-control" });
    const button = control.createEl("button", { cls: "inkedmark-icon-button" });
    setIcon(button, "link-2");
    button.setAttribute("aria-label", "Link sticker options");
    button.setAttribute("title", "Create link sticker or copy link address");
    button.addEventListener("click", () => {
      if (this.linkEditorEl) {
        this.closeLinkEditor();
        return;
      }
      this.closeOtherAdjustmentPanels("link");
      const editor = this.root.createDiv({
        cls: "inkedmark-tool-popover inkedmark-link-editor",
      });
      this.linkEditorEl = editor;
      this.setOpenPopover(editor, button);
      editor.createDiv({ cls: "inkedmark-link-editor-heading", text: "Link sticker" });
      if (this.callbacks.onCreateLinkSticker) {
        const create = editor.createEl("button", {
          cls: "inkedmark-link-editor-action is-primary",
          text: "Create link sticker",
        });
        create.addEventListener("click", () => {
          this.closeLinkEditor();
          this.callbacks.onCreateLinkSticker?.();
        });
      }
      if (this.callbacks.onCopySelectionLink) {
        const copy = editor.createEl("button", {
          cls: "inkedmark-link-editor-action",
          text: "Copy link address",
        });
        copy.addEventListener("click", () => {
          this.closeLinkEditor();
          this.callbacks.onCopySelectionLink?.();
        });
      }
    });
  }

  private closeLinkEditor(): void {
    if (this.openPopoverEl === this.linkEditorEl) this.clearOpenPopover();
    this.linkEditorEl?.remove();
    this.linkEditorEl = null;
  }

  private iconButton(icon: string, label: string, onClick: () => void): HTMLButtonElement {
    const button = this.stripEl.createEl("button", { cls: "inkedmark-icon-button" });
    setIcon(button, icon);
    button.setAttribute("aria-label", label);
    button.addEventListener("click", onClick);
    return button;
  }

  private addSeparator(): void {
    this.stripEl.createDiv({ cls: "inkedmark-sep" });
  }

  private closeOtherAdjustmentPanels(keep: "page" | "eraser" | "select" | "link"): void {
    if (keep !== "page") this.closePageTemplatePanel();
    if (keep !== "eraser") this.closeEraserEditor();
    if (keep !== "select") this.closeSelectEditor();
    if (keep !== "link") this.closeLinkEditor();
  }

  private closePageTemplatePanel(): void {
    this.pageTemplatePanelEl?.removeClass("is-open");
    if (this.openPopoverEl === this.pageTemplatePanelEl) this.clearOpenPopover();
  }

  private setOpenPopover(editor: HTMLElement, anchor: HTMLElement): void {
    this.openPopoverEl = editor;
    this.openPopoverAnchor = anchor;
    this.positionOpenPopover();
  }

  private clearOpenPopover(): void {
    this.openPopoverEl = null;
    this.openPopoverAnchor = null;
  }

  private positionOpenPopover(): void {
    const editor = this.openPopoverEl;
    const anchor = this.openPopoverAnchor;
    if (!editor || !anchor || !editor.isConnected || !anchor.isConnected) return;
    const rootRect = this.root.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const width = editor.offsetWidth || 250;
    const left = clamp(anchorRect.left - rootRect.left, 8, Math.max(8, rootRect.width - width - 8));
    editor.style.left = `${left}px`;
  }

  private toggleEraserEditor(anchor: HTMLButtonElement): void {
    if (this.eraserEditorEl) {
      this.closeEraserEditor();
      return;
    }
    this.closeOtherAdjustmentPanels("eraser");
    const editor = this.root.createDiv({ cls: "inkedmark-tool-popover inkedmark-eraser-editor" });
    this.eraserEditorEl = editor;
    this.setOpenPopover(editor, anchor);
    const row = editor.createDiv({ cls: "inkedmark-preset-editor-row" });
    row.createSpan({ cls: "inkedmark-preset-editor-label", text: "Eraser diameter" });
    const value = row.createSpan({
      cls: "inkedmark-preset-editor-value",
      text: `${formatPenSize(this.state.eraserSize)} px`,
    });
    const slider = editor.createEl("input", { cls: "inkedmark-preset-size-slider", type: "range" });
    ignoreObsidianSwipe(slider);
    slider.min = "8";
    slider.max = "128";
    slider.step = "1";
    slider.value = String(this.state.eraserSize);
    slider.setAttribute("aria-label", "Eraser diameter");
    slider.addEventListener("input", () => {
      this.state.eraserSize = Number(slider.value);
      value.setText(`${formatPenSize(this.state.eraserSize)} px`);
      this.callbacks.onEraserSizeChange?.(this.state.eraserSize);
    });
    slider.addEventListener("change", () =>
      this.callbacks.onEraserSizeCommit?.(this.state.eraserSize),
    );
  }

  private closeEraserEditor(): void {
    if (this.openPopoverEl === this.eraserEditorEl) this.clearOpenPopover();
    this.eraserEditorEl?.remove();
    this.eraserEditorEl = null;
  }

  private toggleSelectEditor(anchor: HTMLButtonElement): void {
    if (this.selectEditorEl) {
      this.closeSelectEditor();
      return;
    }
    this.closeOtherAdjustmentPanels("select");
    const editor = this.root.createDiv({
      cls: "inkedmark-tool-popover inkedmark-select-editor",
    });
    this.selectEditorEl = editor;
    this.setOpenPopover(editor, anchor);

    const heading = editor.createDiv({ cls: "inkedmark-selection-heading" });
    heading.createSpan({ text: "Lasso" });
    heading.createSpan({
      cls: "inkedmark-selection-count",
      text: `${this.selectionCount} selected`,
    });

    const shapes = editor.createDiv({ cls: "inkedmark-selection-shapes" });
    const shapeButtons = new Map<SelectionShape, HTMLButtonElement>();
    for (const [shape, label] of [
      ["rectangle", "Rectangle"],
      ["freehand", "Free lasso"],
    ] as const) {
      const button = shapes.createEl("button", { text: label });
      button.toggleClass("is-active", shape === this.selectionShape);
      button.addEventListener("click", () => {
        this.selectionShape = shape;
        for (const [candidate, item] of shapeButtons) {
          item.toggleClass("is-active", candidate === shape);
        }
        this.callbacks.onSelectionShapeChange?.(shape);
      });
      shapeButtons.set(shape, button);
    }

    const colorRow = editor.createDiv({ cls: "inkedmark-selection-row" });
    colorRow.createSpan({ text: "Ink colour" });
    const color = colorRow.createEl("input", { type: "color" });
    color.value = normalizeColorInput(this.state.color);
    color.disabled = this.selectionCount === 0;
    color.addEventListener("change", () => this.callbacks.onSelectionColorChange?.(color.value));

    this.buildSelectionSlider(editor, "Selection size", 50, 200, 5, (factor) =>
      this.callbacks.onSelectionScale?.(factor),
    );
    this.buildSelectionSlider(editor, "Stroke thickness", 75, 140, 5, (factor) =>
      this.callbacks.onSelectionThicknessScale?.(factor),
    );

    const remove = editor.createEl("button", {
      cls: "inkedmark-selection-delete",
      text: "Delete selected objects",
    });
    remove.disabled = this.selectionCount === 0;
    remove.addEventListener("click", () => this.callbacks.onDeleteSelection?.());
  }

  private buildSelectionSlider(
    parent: HTMLElement,
    label: string,
    min: number,
    max: number,
    step: number,
    onCommit: (factor: number) => void,
  ): void {
    const row = parent.createDiv({ cls: "inkedmark-selection-slider-row" });
    const heading = row.createDiv({ cls: "inkedmark-selection-slider-heading" });
    heading.createSpan({ text: label });
    const value = heading.createSpan({ cls: "inkedmark-selection-slider-value", text: "100%" });
    const slider = row.createEl("input", { type: "range" });
    ignoreObsidianSwipe(slider);
    slider.min = String(min);
    slider.max = String(max);
    slider.step = String(step);
    slider.value = "100";
    slider.disabled = this.selectionCount === 0;
    slider.setAttribute("aria-label", label);
    let applied = 100;
    slider.addEventListener("input", () => value.setText(`${slider.value}%`));
    slider.addEventListener("change", () => {
      const next = Number(slider.value);
      if (!Number.isFinite(next) || next === applied) return;
      onCommit(next / applied);
      applied = next;
    });
  }

  private closeSelectEditor(): void {
    if (this.openPopoverEl === this.selectEditorEl) this.clearOpenPopover();
    this.selectEditorEl?.remove();
    this.selectEditorEl = null;
  }

  private buildPageTemplateControl(): void {
    const control = this.stripEl.createDiv({ cls: "inkedmark-page-template-control" });
    const toggle = control.createEl("button", { cls: "inkedmark-page-template-toggle" });
    setIcon(toggle, "layout-grid");
    toggle.setAttribute("aria-label", "Page background template");
    toggle.addEventListener("click", () => {
      if (this.pageTemplatePanelEl?.hasClass("is-open")) {
        this.closePageTemplatePanel();
        return;
      }
      this.closeOtherAdjustmentPanels("page");
      this.pageTemplatePanelEl?.addClass("is-open");
      if (this.pageTemplatePanelEl) this.setOpenPopover(this.pageTemplatePanelEl, toggle);
    });

    const panel = this.root.createDiv({ cls: "inkedmark-page-template-panel" });
    this.pageTemplatePanelEl = panel;
    if (this.pdfMode) {
      panel.createDiv({
        cls: "inkedmark-pdf-page-controls-note",
        text: "Page size and background come from the source PDF.",
      });
    }
    const choices = panel.createDiv({ cls: "inkedmark-page-template-choices" });
    const definitions: Array<[PageTemplate, string, string]> = [
      ["plain", "square", "Plain paper"],
      ["ruled", "rows-3", "Ruled paper"],
      ["grid", "layout-grid", "Grid paper"],
    ];
    for (const [template, icon, label] of definitions) {
      const button = choices.createEl("button", { cls: "inkedmark-page-template-choice" });
      setIcon(button, icon);
      button.setAttribute("aria-label", label);
      button.addEventListener("click", () => {
        if (this.pdfMode || this.pageTemplateLocked) return;
        this.pageTemplate = template;
        this.syncPageTemplateControl();
        this.callbacks.onPageTemplateChange?.(this.pageTemplate, this.pageTemplateSpacing);
      });
      this.pageTemplateButtons.set(template, button);
    }
    const spacingRow = panel.createDiv({ cls: "inkedmark-preset-editor-row" });
    spacingRow.createSpan({ cls: "inkedmark-preset-editor-label", text: "Spacing" });
    this.pageTemplateSpacingValue = spacingRow.createSpan({
      cls: "inkedmark-preset-editor-value",
      text: `${formatPenSize(this.pageTemplateSpacing)} px`,
    });
    const slider = panel.createEl("input", {
      cls: "inkedmark-preset-size-slider",
      type: "range",
    });
    ignoreObsidianSwipe(slider);
    this.pageTemplateSlider = slider;
    slider.min = String(MIN_PAGE_TEMPLATE_SPACING);
    slider.max = String(MAX_PAGE_TEMPLATE_SPACING);
    slider.step = "2";
    slider.value = String(this.pageTemplateSpacing);
    slider.setAttribute("aria-label", "Page line or grid spacing");
    slider.addEventListener("input", () => {
      this.pageTemplateSpacing = Number(slider.value);
      this.pageTemplateSpacingValue?.setText(`${formatPenSize(this.pageTemplateSpacing)} px`);
    });
    slider.addEventListener("change", () =>
      this.callbacks.onPageTemplateChange?.(this.pageTemplate, this.pageTemplateSpacing),
    );

    const colorRow = panel.createDiv({
      cls: "inkedmark-preset-editor-row inkedmark-page-color-row",
    });
    colorRow.createSpan({ cls: "inkedmark-preset-editor-label", text: "Paper color" });
    const colorControls = colorRow.createDiv({ cls: "inkedmark-page-color-controls" });
    for (const [color, label] of Object.entries(PAPER_COLOR_PRESETS)) {
      const button = colorControls.createEl("button", { cls: "inkedmark-page-color-swatch" });
      button.setCssProps({ "--inkedmark-page-choice": color });
      button.setAttribute("aria-label", label);
      button.addEventListener("click", () => {
        if (this.pdfMode) return;
        this.pageColor = color as PageColor;
        this.syncPageTemplateControl();
        this.callbacks.onPageColorChange?.(this.pageColor);
      });
      this.pageColorButtons.set(color as PageColor, button);
    }

    const widthRow = panel.createDiv({
      cls: "inkedmark-page-width-row",
    });
    widthRow.createSpan({ cls: "inkedmark-preset-editor-label", text: "Paper width" });
    const widthChoices = widthRow.createDiv({ cls: "inkedmark-page-width-presets" });
    for (const width of PAPER_WIDTH_PRESETS) {
      const button = widthChoices.createEl("button", {
        cls: "inkedmark-page-width-choice",
        text: String(width),
      });
      button.setAttribute("aria-label", `Set paper width to ${width}`);
      button.addEventListener("click", () => {
        if (this.pdfMode) return;
        void Promise.resolve(this.callbacks.onPaperWidthChange?.(width) ?? true).then(
          (accepted) => {
            if (!accepted) return;
            this.paperWidth = width;
            this.syncPageTemplateControl();
          },
        );
      });
      this.paperWidthButtons.set(width, button);
    }

    const lockRow = panel.createDiv({ cls: "inkedmark-page-template-lock-row" });
    this.pageTemplateLockButton = lockRow.createEl("button", {
      cls: "inkedmark-page-template-lock",
    });
    this.pageTemplateLockButton.addEventListener("click", () => {
      if (this.pdfMode) return;
      const next = !this.pageTemplateLocked;
      void Promise.resolve(this.callbacks.onPageTemplateLockChange?.(next) ?? true).then(
        (accepted) => {
          if (!accepted) return;
          this.pageTemplateLocked = next;
          this.syncPageTemplateControl();
        },
      );
    });
    this.syncPageTemplateControl();
  }

  private syncPageTemplateControl(): void {
    for (const [template, button] of this.pageTemplateButtons) {
      button.toggleClass("is-active", template === this.pageTemplate);
      button.disabled = this.pdfMode || this.pageTemplateLocked;
    }
    if (this.pageTemplateSlider) {
      this.pageTemplateSlider.disabled =
        this.pdfMode || this.pageTemplateLocked || this.pageTemplate === "plain";
      this.pageTemplateSlider.value = String(this.pageTemplateSpacing);
    }
    this.pageTemplateSpacingValue?.setText(`${formatPenSize(this.pageTemplateSpacing)} px`);
    const visibleColor =
      this.pageColor === "theme"
        ? this.root.ownerDocument.body.classList.contains("theme-dark")
          ? "#111111"
          : "#ffffff"
        : normalizePageColor(this.pageColor, "#ffffff");
    for (const [color, button] of this.pageColorButtons) {
      button.toggleClass("is-active", color === visibleColor);
      button.disabled = this.pdfMode;
    }
    for (const [width, button] of this.paperWidthButtons) {
      button.toggleClass("is-active", width === this.paperWidth);
      button.disabled = this.pdfMode;
    }
    if (this.pageTemplateLockButton) {
      this.pageTemplateLockButton.disabled = this.pdfMode;
      setIcon(this.pageTemplateLockButton, this.pageTemplateLocked ? "lock-keyhole" : "unlock");
      this.pageTemplateLockButton.setAttribute(
        "aria-label",
        this.pdfMode
          ? "PDF page geometry is fixed by the source document"
          : this.pageTemplateLocked
            ? "Unlock paper layout"
            : "Lock paper layout",
      );
      this.pageTemplateLockButton.setAttribute(
        "data-tooltip-position",
        this.pageTemplateLocked ? "Paper is locked to the handwriting" : "Lock paper layout",
      );
    }
  }

  setPageTemplateState(config: PageTemplateConfigV1): void {
    this.pageTemplate = config.template;
    this.pageTemplateSpacing = config.spacing;
    this.pageTemplateLocked = config.locked;
    this.pageColor = config.color;
    this.syncPageTemplateControl();
  }

  setPaperWidth(width: number): void {
    if (!isPaperWidthPreset(width)) return;
    this.paperWidth = width;
    this.syncPageTemplateControl();
  }

  /** Reflect the current state on the buttons. */
  syncActive(): void {
    for (const [tool, button] of this.toolButtons) {
      button.toggleClass("is-active", tool === this.state.tool);
    }
    for (const [id, button] of this.presetButtons) {
      button.toggleClass("is-active", id === this.state.activePresetId);
    }
    this.pressureButton.toggleClass("is-active", this.state.pressureEnabled);
  }

  setState(state: ToolbarState): void {
    this.state = state;
    this.syncActive();
  }

  setSelectionState(count: number, shape: SelectionShape): void {
    const changed = this.selectionCount !== count || this.selectionShape !== shape;
    this.selectionCount = count;
    this.selectionShape = shape;
    if (changed && this.selectEditorEl) {
      this.closeSelectEditor();
      const button = this.toolButtons.get("select");
      if (button && this.state.tool === "select") this.toggleSelectEditor(button);
    }
  }

  /** Refresh Pen Box buttons after preset CRUD without rebuilding the host view. */
  setPresets(presets: readonly PenPresetV1[]): void {
    this.presets = [...presets];
    this.buildPenBox();
    this.syncActive();
  }

  destroy(): void {
    window.removeEventListener("resize", this.handleViewportChange);
    window.visualViewport?.removeEventListener("resize", this.handleViewportChange);
    window.visualViewport?.removeEventListener("scroll", this.handleViewportChange);
    this.stripEl.removeEventListener("scroll", this.handleViewportChange);
    this.penBoxResizeObserver?.disconnect();
    this.penBoxResizeObserver = null;
    this.closePageTemplatePanel();
    this.closeEraserEditor();
    this.closeSelectEditor();
    this.closeLinkEditor();
    this.root.remove();
  }
}

function formatPenSize(size: number): string {
  return Number.isInteger(size)
    ? String(size)
    : size.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

/** Match Obsidian's own range inputs so its mobile drawer gesture ignores them. */
function ignoreObsidianSwipe(element: HTMLElement): void {
  element.dataset.ignoreSwipe = "true";
}

function normalizeColorInput(color: string): string {
  return /^#[0-9a-f]{6}$/i.test(color) ? color : "#1a1a1a";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function toolbarStateFromPreset(preset: PenPresetV1): ToolbarState {
  return {
    tool: preset.style.tool,
    color: preset.style.color,
    size: preset.style.size,
    eraserSize: preset.style.tool === "eraser" ? preset.style.size : DEFAULT_ERASER_SIZE,
    pressureEnabled: preset.style.pressure.enabled,
    opacity: preset.style.opacity,
    pressure: { ...preset.style.pressure },
    freehand: { ...preset.style.freehand },
    activePresetId: preset.id,
  };
}

export function applyPresetToToolbarState(state: ToolbarState, preset: PenPresetV1): void {
  state.tool = preset.style.tool;
  if (preset.style.tool === "eraser") {
    state.eraserSize = preset.style.size;
    state.activePresetId = preset.id;
    return;
  }
  state.color = preset.style.color;
  state.size = preset.style.size;
  state.pressureEnabled = preset.style.pressure.enabled;
  state.opacity = preset.style.opacity;
  state.pressure = { ...preset.style.pressure };
  state.freehand = { ...preset.style.freehand };
  state.activePresetId = preset.id;
}
