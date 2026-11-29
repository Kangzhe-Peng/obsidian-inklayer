/** Pen Box management and preset editor UI. */

import { Modal, Notice, Setting, setIcon } from "obsidian";
import { resolveHighlighterColor } from "../canvas/ink-color";
import {
  clonePreset,
  defaultPenPresets,
  exportPresetStore,
  importPresetStore,
  type PenPresetV1,
  type PresetTool,
  uniquePresetId,
  validatePenPreset,
} from "../ink/presets";
import { recommendPressureInputRange, summarizePressureSamples } from "../ink/calibration";
import { outlineToSvgPath, strokeOutline } from "../ink/freehand";
import { mapConfiguredPressure } from "../ink/pressure";
import type { PressureCurve } from "../model/stroke-style";
import { cssPxToMm, formatThicknessMm, mmToCssPx } from "../model/pen-thickness";
import type InkedMarkPlugin from "../main";
import { ConfirmModal } from "./confirm-modal";

export class PenBoxModal extends Modal {
  constructor(
    private readonly plugin: InkedMarkPlugin,
    private readonly onChange: () => void,
  ) {
    super(plugin.app);
  }

  override onOpen(): void {
    this.modalEl.addClass("inkedmark-pen-box-modal");
    this.titleEl.setText("Pen Box");
    this.render();
  }

  private render(): void {
    const root = this.contentEl;
    root.empty();

    const intro = root.createDiv({ cls: "inkedmark-pen-box-intro" });
    const introCopy = intro.createDiv();
    introCopy.createEl("h3", { text: "Your pens, ready for the page" });
    introCopy.createEl("p", {
      text: "Choose a pen to make it active. Add or duplicate presets to keep a separately tuned pen for every tablet, stylus, or writing style.",
    });
    const addButton = intro.createEl("button", {
      cls: "mod-cta inkedmark-pen-box-add-button",
    });
    setIcon(addButton, "plus");
    addButton.createSpan({ text: "Add preset" });
    addButton.addEventListener("click", () => this.addPreset());

    const presets = this.plugin.settings.penPresets;
    const grid = root.createDiv({ cls: "inkedmark-pen-card-grid" });
    for (let index = 0; index < presets.length; index++) {
      const preset = presets[index];
      this.renderPresetCard(grid, preset, index, presets);
    }

    const addCard = grid.createEl("button", { cls: "inkedmark-pen-add-card" });
    const addCardIcon = addCard.createSpan({ cls: "inkedmark-pen-add-card-icon" });
    setIcon(addCardIcon, "plus");
    addCard.createSpan({ cls: "inkedmark-pen-add-card-title", text: "Add a new pen" });
    addCard.createSpan({
      cls: "inkedmark-pen-add-card-hint",
      text: "Start from the default writing pen",
    });
    addCard.addEventListener("click", () => this.addPreset());

    const actions = root.createDiv({ cls: "inkedmark-pen-box-actions inkedmark-pen-box-utility" });

    const exportButton = actions.createEl("button", { text: "Export JSON" });
    exportButton.addEventListener("click", () => this.exportJson());

    const input = actions.createEl("input", { type: "file" });
    input.accept = ".json,application/json";
    input.addClass("inkedmark-file-input");
    input.addEventListener("change", () => void this.importJson(input, "merge"));
    const importButton = actions.createEl("button", { text: "Import JSON" });
    importButton.addEventListener("click", () => input.click());

    const replaceInput = actions.createEl("input", { type: "file" });
    replaceInput.accept = ".json,application/json";
    replaceInput.addClass("inkedmark-file-input");
    replaceInput.addEventListener("change", () => void this.importJson(replaceInput, "replace"));
    const replaceButton = actions.createEl("button", { text: "Replace from JSON" });
    replaceButton.addEventListener("click", () => replaceInput.click());

    const reset = actions.createEl("button", { text: "Restore defaults" });
    reset.addEventListener("click", () => void this.restoreDefaults());
  }

  private renderPresetCard(
    grid: HTMLElement,
    preset: PenPresetV1,
    index: number,
    presets: PenPresetV1[],
  ): void {
    const active = preset.id === this.plugin.settings.activePresetId;
    const card = grid.createDiv({ cls: "inkedmark-pen-card" });
    card.toggleClass("is-active", active);
    card.setCssProps({
      "--inkedmark-preset-color": resolveHighlighterColor(preset.style.color, preset.style.tool),
      "--inkedmark-pen-preview-size": String(preset.style.size),
    });

    const preview = card.createDiv({ cls: "inkedmark-pen-card-preview" });
    preview.createDiv({ cls: "inkedmark-pen-card-stroke" });
    if (active) {
      const badge = preview.createDiv({ cls: "inkedmark-pen-card-active" });
      setIcon(badge, "check");
      badge.createSpan({ text: "Active" });
    }

    const body = card.createDiv({ cls: "inkedmark-pen-card-body" });
    body.createEl("h4", { text: preset.name });
    const specs = body.createDiv({ cls: "inkedmark-pen-card-specs" });
    specs.createSpan({
      text:
        preset.style.tool === "eraser"
          ? "Eraser"
          : preset.style.tool === "highlighter"
            ? "Highlighter"
            : "Pen",
    });
    specs.createSpan({
      text:
        preset.style.tool === "eraser"
          ? `${preset.style.size}px`
          : formatThicknessMm(preset.style.size),
    });
    specs.createSpan({ text: `${Math.round(preset.style.opacity * 100)}% opacity` });

    const primary = body.createEl("button", {
      text: active ? "Selected" : "Use pen",
      cls: active ? "inkedmark-pen-use is-selected" : "inkedmark-pen-use mod-cta",
    });
    primary.disabled = active;
    primary.addEventListener("click", () => void this.activatePreset(preset.id));

    const cardActions = body.createDiv({ cls: "inkedmark-pen-card-actions" });
    this.cardButton(cardActions, "pencil", "Edit", () => this.editPreset(preset));
    this.cardButton(cardActions, "copy", "Duplicate", () => void this.duplicatePreset(preset));
    this.cardButton(cardActions, "arrow-up", "Move up", () => void this.movePreset(index, -1), {
      disabled: index === 0,
      compact: true,
    });
    this.cardButton(cardActions, "arrow-down", "Move down", () => void this.movePreset(index, 1), {
      disabled: index === presets.length - 1,
      compact: true,
    });
    this.cardButton(cardActions, "trash-2", "Delete", () => void this.deletePreset(preset), {
      disabled: presets.length === 1,
      warning: true,
    });
  }

  private cardButton(
    parent: HTMLElement,
    icon: string,
    label: string,
    onClick: () => void,
    options: { disabled?: boolean; compact?: boolean; warning?: boolean } = {},
  ): void {
    const button = parent.createEl("button", {
      cls: options.compact ? "inkedmark-pen-card-icon-action" : "inkedmark-pen-card-action",
    });
    if (options.warning) button.addClass("mod-warning");
    button.disabled = options.disabled ?? false;
    setIcon(button, icon);
    if (!options.compact) button.createSpan({ text: label });
    button.setAttribute("aria-label", label);
    button.addEventListener("click", onClick);
  }

  private async activatePreset(id: string): Promise<void> {
    this.plugin.settings.activePresetId = id;
    await this.persist();
    this.render();
  }

  private editPreset(preset: PenPresetV1): void {
    new PenPresetEditorModal(this.plugin, clonePreset(preset), async (next) => {
      const position = this.plugin.settings.penPresets.findIndex((item) => item.id === preset.id);
      if (position < 0) return;
      this.plugin.settings.penPresets[position] = { ...next, order: position };
      await this.persist();
      this.render();
    }).open();
  }

  private async duplicatePreset(preset: PenPresetV1): Promise<void> {
    const presets = this.plugin.settings.penPresets;
    const used = new Set(presets.map((item) => item.id));
    const copy = clonePreset(preset);
    copy.id = uniquePresetId(`${preset.id}-copy`, used);
    copy.name = `${preset.name} copy`;
    copy.order = presets.length;
    presets.push(copy);
    await this.persist();
    this.render();
  }

  private async movePreset(index: number, direction: -1 | 1): Promise<void> {
    const presets = this.plugin.settings.penPresets;
    const target = index + direction;
    if (target < 0 || target >= presets.length) return;
    [presets[index], presets[target]] = [presets[target], presets[index]];
    await this.renumberAndPersist();
    this.render();
  }

  private async deletePreset(preset: PenPresetV1): Promise<void> {
    if (this.plugin.settings.penPresets.length === 1) return;
    const confirmed = await ConfirmModal.confirm(this.plugin.app, {
      title: `Delete “${preset.name}”?`,
      message: "Existing strokes keep their captured style. This only removes the reusable pen.",
      cta: "Delete",
    });
    if (!confirmed) return;
    this.plugin.settings.penPresets = this.plugin.settings.penPresets.filter(
      (item) => item.id !== preset.id,
    );
    if (this.plugin.settings.activePresetId === preset.id) {
      this.plugin.settings.activePresetId = this.plugin.settings.penPresets[0].id;
    }
    await this.renumberAndPersist();
    this.render();
  }

  private addPreset(): void {
    const presets = this.plugin.settings.penPresets;
    const draft = clonePreset(defaultPenPresets()[0]);
    draft.id = uniquePresetId("new-pen", new Set(presets.map((item) => item.id)));
    draft.name = "New pen";
    draft.order = presets.length;
    new PenPresetEditorModal(this.plugin, draft, async (next) => {
      this.plugin.settings.penPresets.push(next);
      this.plugin.settings.activePresetId = next.id;
      await this.renumberAndPersist();
      this.render();
    }).open();
  }

  private exportJson(): void {
    const text = exportPresetStore(
      this.plugin.settings.penPresets,
      this.plugin.settings.activePresetId,
    );
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const anchor = this.contentEl.createEl("a", { cls: "inkedmark-file-input" });
    anchor.href = url;
    anchor.download = "inklayer-pen-box.json";
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private async importJson(input: HTMLInputElement, mode: "merge" | "replace"): Promise<void> {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const imported = importPresetStore(
        await file.text(),
        mode === "merge" ? this.plugin.settings.penPresets : [],
      );
      if (mode === "replace") {
        const confirmed = await ConfirmModal.confirm(this.plugin.app, {
          title: "Replace the Pen Box from JSON?",
          message:
            "This replaces all reusable presets and their order. Existing strokes are not changed.",
          cta: "Replace",
        });
        if (!confirmed) return;
        this.plugin.settings.penPresets = imported.presets;
      } else {
        this.plugin.settings.penPresets.push(...imported.presets);
      }
      this.plugin.settings.activePresetId = imported.activePresetId;
      await this.renumberAndPersist();
      this.render();
      new Notice(
        mode === "replace"
          ? `inklayer: replaced the Pen Box with ${imported.presets.length} preset(s).`
          : `inklayer: imported ${imported.presets.length} pen preset(s).`,
      );
    } catch (error) {
      new Notice(
        `inklayer: import failed — ${error instanceof Error ? error.message : String(error)}`,
        8000,
      );
    }
  }

  private async restoreDefaults(): Promise<void> {
    const confirmed = await ConfirmModal.confirm(this.plugin.app, {
      title: "Restore the default Pen Box?",
      message: "This replaces reusable presets only. Existing strokes are not changed.",
      cta: "Restore",
    });
    if (!confirmed) return;
    this.plugin.settings.penPresets = defaultPenPresets();
    this.plugin.settings.activePresetId = this.plugin.settings.penPresets[0].id;
    await this.persist();
    this.render();
  }

  private async renumberAndPersist(): Promise<void> {
    this.plugin.settings.penPresets.forEach((preset, index) => {
      preset.order = index;
    });
    await this.persist();
  }

  private async persist(): Promise<void> {
    await this.plugin.saveSettings();
    this.onChange();
  }
}

class PenPresetEditorModal extends Modal {
  private readonly previewStrokes: number[][] = [];
  private readonly pressureSamples: number[] = [];
  private activePreviewStroke: number[] | null = null;
  private activePointerId: number | null = null;
  private previewLayer: SVGGElement | null = null;
  private curvePath: SVGPathElement | null = null;
  private previewSummaryEl: HTMLElement | null = null;
  private previewFrame: number | null = null;

  constructor(
    plugin: InkedMarkPlugin,
    private readonly draft: PenPresetV1,
    private readonly onSave: (preset: PenPresetV1) => Promise<void>,
  ) {
    super(plugin.app);
  }

  override onOpen(): void {
    this.modalEl.addClass("inkedmark-pen-editor-modal");
    this.titleEl.setText("Tune a pen for this device");
    this.renderEditor();
  }

  override onClose(): void {
    if (this.previewFrame !== null) window.cancelAnimationFrame(this.previewFrame);
    this.previewFrame = null;
    this.contentEl.empty();
  }

  private renderEditor(): void {
    const root = this.contentEl;
    root.empty();
    this.previewLayer = null;
    this.curvePath = null;
    this.previewSummaryEl = null;

    root.createEl("p", {
      cls: "inkedmark-pen-editor-intro",
      text: "Write in the test pad, then adjust the controls. Your existing test strokes update instantly, so every change is easy to compare before saving.",
    });

    const layout = root.createDiv({ cls: "inkedmark-pen-editor-layout" });
    const controls = layout.createDiv({ cls: "inkedmark-pen-editor-controls" });
    const preview = layout.createDiv({ cls: "inkedmark-pen-editor-preview-column" });

    const basics = this.section(
      controls,
      "1. Pen basics",
      "Set the everyday width and appearance first.",
    );

    new Setting(basics)
      .setName("Preset name")
      .setDesc("Include the tablet or stylus name if this preset is device-specific.")
      .addText((text) =>
        text.setValue(this.draft.name).onChange((value) => {
          this.draft.name = value;
        }),
      );
    new Setting(basics).setName("Tool").addDropdown((dropdown) =>
      dropdown
        .addOptions({ pen: "Pen", highlighter: "Highlighter", eraser: "Eraser" })
        .setValue(this.draft.style.tool)
        .onChange((value) => {
          const tool = value as PresetTool;
          const size = tool === "eraser" && this.draft.style.size < 8 ? 24 : this.draft.style.size;
          this.draft.style = { ...this.draft.style, tool, size };
          this.renderEditor();
        }),
    );

    const isEraser = this.draft.style.tool === "eraser";
    if (!isEraser) {
      new Setting(basics).setName("Color").addColorPicker((picker) =>
        picker
          .setValue(resolveHighlighterColor(this.draft.style.color, this.draft.style.tool))
          .onChange((value) => {
            this.draft.style.color = value;
            this.refreshPreview();
          }),
      );
    }
    this.sliderField(
      basics,
      isEraser ? "Eraser diameter" : "Thickness (mm)",
      isEraser
        ? "Touch target diameter."
        : "Normal writing width. Tune this before pressure response.",
      isEraser ? this.draft.style.size : cssPxToMm(this.draft.style.size),
      isEraser ? 8 : 0.15,
      isEraser ? 128 : this.draft.style.tool === "highlighter" ? 6 : 1.5,
      isEraser ? 1 : 0.01,
      (value) => {
        this.draft.style.size = isEraser ? value : mmToCssPx(value);
        this.refreshPreview();
      },
    );
    if (isEraser) {
      preview.createDiv({
        cls: "inkedmark-pen-preview-empty",
        text: "Eraser presets store a reusable diameter. Switch the tool to Pen or Highlighter to open the live ink test pad.",
      });
      this.renderActions(root);
      return;
    }

    this.percentSlider(basics, "Opacity", this.draft.style.opacity, (value) => {
      this.draft.style.opacity = value;
      this.refreshPreview();
    });

    const recipes = this.section(
      controls,
      "2. Quick starting points",
      "Pick the symptom closest to your device, then fine-tune one control at a time.",
    );
    const recipeGrid = recipes.createDiv({ cls: "inkedmark-tuning-recipes" });
    this.recipeButton(recipeGrid, "Balanced pen", "默认压感起点，建议按当前设备重新校准", () =>
      this.applyRecipe("balanced"),
    );
    this.recipeButton(
      recipeGrid,
      "Small math details",
      "Keeps superscripts, hooks, and tiny circles responsive.",
      () => this.applyRecipe("detail"),
    );
    this.recipeButton(
      recipeGrid,
      "Reduce jitter",
      "Adds smoothing for noisy digitizers or rough screen protectors.",
      () => this.applyRecipe("stable"),
    );
    this.recipeButton(
      recipeGrid,
      "Even width",
      "For pens or tablets that do not report useful pressure.",
      () => this.applyRecipe("even"),
    );

    const pressure = this.section(
      controls,
      "3. Pressure response",
      "Use the test pad with light, normal, and heavy strokes. Android stylus pressure is read directly from Pointer Events.",
    );

    new Setting(pressure)
      .setName("Use stylus pressure")
      .setDesc("Turn off if the captured P05/P50/P95 values barely change.")
      .addToggle((toggle) =>
        toggle.setValue(this.draft.style.pressure.enabled).onChange((value) => {
          this.draft.style.pressure.enabled = value;
          this.refreshPreview();
        }),
      );
    new Setting(pressure)
      .setName("Response shape")
      .setDesc("Soft favors light strokes; Hard requires more force.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ linear: "Linear", soft: "Soft", medium: "Medium", hard: "Hard" })
          .setValue(this.draft.style.pressure.curve)
          .onChange((value) => {
            this.draft.style.pressure.curve = value as PressureCurve;
            this.refreshPreview();
          }),
      );
    this.sliderField(
      pressure,
      "Lightest input",
      "Raw pressure treated as the light end.",
      this.draft.style.pressure.inputMin,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.pressure.inputMin = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      pressure,
      "Heaviest input",
      "Raw pressure treated as the heavy end.",
      this.draft.style.pressure.inputMax,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.pressure.inputMax = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      pressure,
      "Light-stroke floor",
      "Raise slightly when gentle strokes disappear.",
      this.draft.style.pressure.outputMin,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.pressure.outputMin = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      pressure,
      "Heavy-stroke ceiling",
      "Lower slightly when firm strokes suddenly become too thick.",
      this.draft.style.pressure.outputMax,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.pressure.outputMax = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      pressure,
      "Pressure shaping",
      "Higher values slow the growth toward heavy pressure.",
      this.draft.style.pressure.gamma,
      0.1,
      5,
      0.05,
      (v) => {
        this.draft.style.pressure.gamma = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      pressure,
      "Fallback pressure",
      "Used for a mouse or hardware without positive pressure.",
      this.draft.style.pressure.fallback,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.pressure.fallback = v;
        this.refreshPreview();
      },
    );

    const feel = this.section(
      controls,
      "4. Stroke feel",
      "These controls balance expressiveness, detail retention, and digitizer noise.",
    );
    this.sliderField(
      feel,
      "Width variation",
      "0 gives a steady width; higher values show more pressure contrast.",
      this.draft.style.freehand.thinning,
      -1,
      1,
      0.05,
      (v) => {
        this.draft.style.freehand.thinning = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      feel,
      "Edge smoothing",
      "Raise for rough edges; reduce if corners feel rounded.",
      this.draft.style.freehand.smoothing,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.freehand.smoothing = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      feel,
      "Path stabilization",
      "Raise for shaky input; reduce when small turns are being simplified.",
      this.draft.style.freehand.streamline,
      0,
      1,
      0.01,
      (v) => {
        this.draft.style.freehand.streamline = v;
        this.refreshPreview();
      },
    );

    const advanced = controls.createEl("details", { cls: "inkedmark-pen-advanced" });
    advanced.createEl("summary", { text: "Advanced stroke endings" });
    advanced.createEl("p", {
      text: "Keep both at zero for math notes: long tapers can make dots and short marks disappear.",
    });
    this.sliderField(
      advanced,
      "Start taper",
      "Length in canvas pixels.",
      this.draft.style.freehand.startTaper,
      0,
      512,
      1,
      (v) => {
        this.draft.style.freehand.startTaper = v;
        this.refreshPreview();
      },
    );
    this.sliderField(
      advanced,
      "End taper",
      "Length in canvas pixels.",
      this.draft.style.freehand.endTaper,
      0,
      512,
      1,
      (v) => {
        this.draft.style.freehand.endTaper = v;
        this.refreshPreview();
      },
    );

    this.renderPreview(preview);
    this.renderActions(root);
  }

  private section(parent: HTMLElement, title: string, description: string): HTMLDivElement {
    const section = parent.createDiv({ cls: "inkedmark-pen-editor-section" });
    section.createEl("h3", { text: title });
    section.createEl("p", { cls: "inkedmark-pen-editor-section-desc", text: description });
    return section;
  }

  private recipeButton(
    parent: HTMLElement,
    title: string,
    description: string,
    onClick: () => void,
  ): void {
    const button = parent.createEl("button", { cls: "inkedmark-tuning-recipe" });
    button.createSpan({ cls: "inkedmark-tuning-recipe-title", text: title });
    button.createSpan({ cls: "inkedmark-tuning-recipe-desc", text: description });
    button.addEventListener("click", onClick);
  }

  private applyRecipe(recipe: "balanced" | "detail" | "stable" | "even"): void {
    const pressure = this.draft.style.pressure;
    const freehand = this.draft.style.freehand;
    if (recipe === "balanced") {
      Object.assign(pressure, {
        enabled: true,
        inputMin: 0.07,
        inputMax: 0.95,
        outputMin: 0.03,
        outputMax: 0.89,
        curve: "soft",
        gamma: 2.35,
        fallback: 0.5,
      });
      Object.assign(freehand, {
        thinning: 0.75,
        smoothing: 0.38,
        streamline: 0.14,
        startTaper: 0,
        endTaper: 0,
      });
      this.draft.style.size = 2.6;
    } else if (recipe === "detail") {
      Object.assign(pressure, {
        enabled: true,
        outputMin: 0.04,
        outputMax: 0.88,
        curve: "soft",
        gamma: 2.35,
      });
      Object.assign(freehand, {
        thinning: 0.75,
        smoothing: 0.34,
        streamline: 0.1,
        startTaper: 0,
        endTaper: 0,
      });
    } else if (recipe === "stable") {
      Object.assign(freehand, { smoothing: 0.55, streamline: 0.42, startTaper: 0, endTaper: 0 });
    } else {
      Object.assign(pressure, { enabled: false, fallback: 0.5 });
      Object.assign(freehand, {
        thinning: 0,
        smoothing: 0.5,
        streamline: 0.35,
        startTaper: 0,
        endTaper: 0,
      });
    }
    this.renderEditor();
  }

  private renderPreview(parent: HTMLElement): void {
    const card = parent.createDiv({ cls: "inkedmark-live-preview-card" });
    card.createEl("h3", { text: "Live handwriting test" });
    card.createEl("p", {
      text: "Write the same small formula lightly, normally, and firmly. Try: x² + ∫ f(t)dt",
    });

    const surface = card.createDiv({ cls: "inkedmark-live-preview-surface" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 640 280");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Draw here to preview the current pen preset");
    const layer = document.createElementNS("http://www.w3.org/2000/svg", "g");
    svg.appendChild(layer);
    surface.appendChild(svg);
    surface.createDiv({
      cls: "inkedmark-live-preview-hint",
      text: "Draw here · existing test ink updates as you tune",
    });
    this.previewLayer = layer;

    svg.addEventListener("pointerdown", (event) => this.beginPreviewStroke(event, svg));
    svg.addEventListener("pointermove", (event) => this.movePreviewStroke(event));
    svg.addEventListener("pointerup", (event) => this.endPreviewStroke(event, svg));
    svg.addEventListener("pointercancel", (event) => this.endPreviewStroke(event, svg));

    this.previewSummaryEl = card.createDiv({ cls: "inkedmark-pressure-summary" });
    const actions = card.createDiv({ cls: "inkedmark-preview-actions" });
    const undo = actions.createEl("button", { text: "Undo test stroke" });
    undo.addEventListener("click", () => {
      this.previewStrokes.pop();
      this.refreshPreview();
    });
    const clear = actions.createEl("button", { text: "Clear test pad" });
    clear.addEventListener("click", () => {
      this.previewStrokes.length = 0;
      this.pressureSamples.length = 0;
      this.refreshPreview();
    });
    const calibrate = actions.createEl("button", {
      cls: "mod-cta",
      text: "Use sampled pressure range",
    });
    calibrate.addEventListener("click", () => this.applySampledRange());

    const graph = card.createDiv({ cls: "inkedmark-pressure-graph" });
    graph.createEl("h4", { text: "Raw pressure → pen response" });
    const graphSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    graphSvg.setAttribute("viewBox", "0 0 240 128");
    graphSvg.setAttribute("aria-label", "Current pressure response curve");
    const guide = document.createElementNS("http://www.w3.org/2000/svg", "path");
    guide.setAttribute("d", "M 12 112 L 228 16 M 12 112 L 228 112 M 12 112 L 12 16");
    guide.setAttribute("class", "inkedmark-pressure-graph-guide");
    const curve = document.createElementNS("http://www.w3.org/2000/svg", "path");
    curve.setAttribute("class", "inkedmark-pressure-graph-curve");
    graphSvg.append(guide, curve);
    graph.appendChild(graphSvg);
    this.curvePath = curve;
    this.refreshPreview();
  }

  private beginPreviewStroke(event: PointerEvent, svg: SVGSVGElement): void {
    if (this.activePointerId !== null || (event.pointerType === "mouse" && event.button !== 0))
      return;
    event.preventDefault();
    this.activePointerId = event.pointerId;
    this.activePreviewStroke = [];
    this.previewStrokes.push(this.activePreviewStroke);
    svg.setPointerCapture(event.pointerId);
    this.appendPreviewEvents(event, svg, false);
  }

  private movePreviewStroke(event: PointerEvent): void {
    if (event.pointerId !== this.activePointerId) return;
    event.preventDefault();
    this.appendPreviewEvents(event, event.currentTarget as SVGSVGElement, true);
  }

  private endPreviewStroke(event: PointerEvent, svg: SVGSVGElement): void {
    if (event.pointerId !== this.activePointerId) return;
    event.preventDefault();
    this.appendPreviewEvents(event, svg, true);
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
    this.activePointerId = null;
    this.activePreviewStroke = null;
    this.refreshPreview();
  }

  private appendPreviewEvents(event: PointerEvent, svg: SVGSVGElement, coalesced: boolean): void {
    if (!this.activePreviewStroke) return;
    const bounds = svg.getBoundingClientRect();
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    const events =
      coalesced && typeof event.getCoalescedEvents === "function"
        ? event.getCoalescedEvents()
        : [event];
    for (const sample of events.length > 0 ? events : [event]) {
      const x = ((sample.clientX - bounds.left) / bounds.width) * 640;
      const y = ((sample.clientY - bounds.top) / bounds.height) * 280;
      const previousPressure =
        this.activePreviewStroke.length >= 3
          ? this.activePreviewStroke[this.activePreviewStroke.length - 1]
          : this.draft.style.pressure.fallback;
      const rawPressure = sample.pressure > 0 ? sample.pressure : previousPressure;
      this.activePreviewStroke.push(x, y, rawPressure);
      if (sample.pointerType === "pen" && sample.pressure > 0) {
        this.pressureSamples.push(sample.pressure);
      }
    }
    this.schedulePreviewRefresh();
  }

  private schedulePreviewRefresh(): void {
    if (this.previewFrame !== null) return;
    this.previewFrame = window.requestAnimationFrame(() => {
      this.previewFrame = null;
      this.refreshPreview();
    });
  }

  private refreshPreview(): void {
    if (this.previewFrame !== null) window.cancelAnimationFrame(this.previewFrame);
    this.previewFrame = null;
    if (this.previewLayer) {
      this.previewLayer.replaceChildren();
      const style = this.draft.style;
      if (style.tool !== "eraser") {
        const options = {
          size: style.size,
          thinning: style.freehand.thinning,
          smoothing: style.freehand.smoothing,
          streamline: style.freehand.streamline,
          simulatePressure: !style.pressure.enabled,
          startTaper: style.freehand.startTaper,
          endTaper: style.freehand.endTaper,
          geometryVersion: style.freehand.geometryVersion ?? 1,
        };
        for (const rawStroke of this.previewStrokes) {
          const mapped = rawStroke.slice();
          for (let index = 2; index < mapped.length; index += 3) {
            mapped[index] = mapConfiguredPressure(mapped[index], style.pressure);
          }
          const pathData = outlineToSvgPath(
            strokeOutline(mapped, options, rawStroke !== this.activePreviewStroke),
          );
          if (!pathData) continue;
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", pathData);
          path.setAttribute("fill", resolveHighlighterColor(style.color, style.tool));
          path.setAttribute("fill-opacity", String(style.opacity));
          this.previewLayer.appendChild(path);
        }
      }
    }

    const summary = summarizePressureSamples(this.pressureSamples);
    if (this.previewSummaryEl) {
      this.previewSummaryEl.setText(
        summary
          ? `Captured ${summary.count} pen samples · P05 ${summary.p05.toFixed(3)} · P50 ${summary.median.toFixed(3)} · P95 ${summary.p95.toFixed(3)}`
          : "No stylus pressure captured yet. A mouse can test shape, but only pen input is used for calibration.",
      );
    }
    if (this.curvePath) {
      const points: string[] = [];
      for (let index = 0; index <= 48; index++) {
        const raw = index / 48;
        const mapped = mapConfiguredPressure(raw, this.draft.style.pressure);
        points.push(
          `${index === 0 ? "M" : "L"} ${(12 + raw * 216).toFixed(2)} ${(112 - mapped * 96).toFixed(2)}`,
        );
      }
      this.curvePath.setAttribute("d", points.join(" "));
    }
  }

  private applySampledRange(): void {
    const range = recommendPressureInputRange(this.pressureSamples);
    if (!range) {
      new Notice(
        "inklayer: write several light, normal, and heavy pen strokes first (at least 20 pressure samples).",
        7000,
      );
      return;
    }
    this.draft.style.pressure.enabled = true;
    this.draft.style.pressure.inputMin = range.inputMin;
    this.draft.style.pressure.inputMax = range.inputMax;
    new Notice(
      `inklayer: sampled input range set to ${range.inputMin.toFixed(2)}–${range.inputMax.toFixed(2)}.`,
    );
    this.renderEditor();
  }

  private renderActions(root: HTMLElement): void {
    const actions = root.createDiv({ cls: "inkedmark-pen-box-actions" });
    const save = actions.createEl("button", { text: "Save preset" });
    save.addClass("mod-cta");
    save.addEventListener("click", () => {
      this.draft.name = this.draft.name.trim();
      const errors = validatePenPreset(this.draft);
      if (errors.length > 0) {
        new Notice(`inklayer: ${errors.join(" ")}`, 8000);
        return;
      }
      void this.onSave(clonePreset(this.draft))
        .then(() => this.close())
        .catch((error: unknown) => {
          new Notice(`inklayer: could not save pen — ${String(error)}`, 8000);
        });
    });
    const cancel = actions.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());
  }

  private sliderField(
    root: HTMLElement,
    name: string,
    description: string,
    initial: number,
    min: number,
    max: number,
    step: number,
    onChange: (value: number) => void,
  ): void {
    const row = root.createDiv({ cls: "inkedmark-tuning-field" });
    const copy = row.createDiv({ cls: "inkedmark-tuning-field-copy" });
    copy.createDiv({ cls: "inkedmark-tuning-field-name", text: name });
    copy.createDiv({ cls: "inkedmark-tuning-field-desc", text: description });
    const controls = row.createDiv({ cls: "inkedmark-tuning-field-controls" });
    const slider = controls.createEl("input", { type: "range" });
    slider.min = String(min);
    slider.max = String(max);
    slider.step = String(step);
    slider.value = String(initial);
    slider.setAttribute("aria-label", name);
    const number = controls.createEl("input", { type: "number", cls: "inkedmark-tuning-number" });
    number.min = String(min);
    number.max = String(max);
    number.step = String(step);
    number.value = String(initial);
    number.setAttribute("aria-label", `${name} exact value`);
    const apply = (value: number) => {
      if (!Number.isFinite(value)) return;
      const clamped = Math.min(max, Math.max(min, value));
      slider.value = String(clamped);
      number.value = String(clamped);
      onChange(clamped);
    };
    slider.addEventListener("input", () => apply(slider.valueAsNumber));
    number.addEventListener("change", () => apply(number.valueAsNumber));
  }

  private percentSlider(
    root: HTMLElement,
    name: string,
    initial: number,
    onChange: (value: number) => void,
  ): void {
    new Setting(root).setName(name).addSlider((slider) =>
      slider
        .setLimits(0, 100, 1)
        .setValue(Math.round(initial * 100))
        .onChange((value) => onChange(value / 100)),
    );
  }
}
