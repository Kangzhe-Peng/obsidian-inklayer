import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const toolbar = readFileSync(join(process.cwd(), "src", "view", "toolbar.ts"), "utf8");
const main = readFileSync(join(process.cwd(), "src", "main.ts"), "utf8");
const inkView = readFileSync(join(process.cwd(), "src", "view", "ink-view.ts"), "utf8");
const settings = readFileSync(join(process.cwd(), "src", "settings.ts"), "utf8");
const inlineModal = readFileSync(join(process.cwd(), "src", "view", "inline-ink-modal.ts"), "utf8");
const surface = readFileSync(join(process.cwd(), "src", "view", "ink-surface.ts"), "utf8");
const embedProcessor = readFileSync(
  join(process.cwd(), "src", "view", "embed-processor.ts"),
  "utf8",
);
const styles = readFileSync(join(process.cwd(), "styles.css"), "utf8");

describe("mobile toolbar layout guards", () => {
  it("gives toolbar icons explicit dimensions independent of theme variables", () => {
    expect(styles).toContain(".inkedmark-toolbar .inkedmark-icon-button > svg");
    expect(styles).toMatch(/flex:\s*0 0 18px/);
    expect(styles).toMatch(/min-width:\s*18px/);
    expect(styles).toMatch(/min-height:\s*18px/);
    expect(styles).toMatch(/\.is-mobile \.inkedmark-status\s*{\s*display:\s*none;/);
  });

  it("keeps the Pen Box toggle before the scrollable preset panel", () => {
    const methodStart = toolbar.indexOf("private buildPenBox");
    const methodEnd = toolbar.indexOf("private beginPenBoxDrag", methodStart);
    const body = toolbar.slice(methodStart, methodEnd);
    expect(body.indexOf('cls: "inkedmark-pen-box-toggle"')).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('cls: "inkedmark-pen-box-panel"')).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('cls: "inkedmark-pen-box-toggle"')).toBeLessThan(
      body.indexOf('cls: "inkedmark-pen-box-panel"'),
    );
  });

  it("reclamps the floating controls when the visible viewport changes", () => {
    expect(toolbar).toContain('window.visualViewport?.addEventListener("resize"');
    expect(toolbar).toContain("new ResizeObserver(this.handleViewportChange)");
    expect(toolbar).toContain("--inkedmark-pen-box-panel-max-height");
    expect(toolbar).toContain('window.visualViewport?.removeEventListener("resize"');
  });

  it("keeps every Inline toolbar tool while compacting its footprint", () => {
    expect(inlineModal).toContain("compact: true");
    expect(inlineModal).not.toContain("textTools: false");
    expect(styles).toContain(".inkedmark-toolbar-compact");
    expect(styles).toMatch(
      /\.is-mobile \.modal\.inkedmark-inline-modal[\s\S]*max-height:\s*100dvh/,
    );
    expect(styles).toMatch(/\.is-mobile \.inkedmark-inline-hint\s*{\s*display:\s*none/);
  });

  it("auto-saves inline handwriting and removes the destructive discard action", () => {
    expect(inlineModal).not.toContain('text: "Discard changes"');
    expect(inlineModal).not.toContain("private discarded");
    expect(inlineModal).toContain("INLINE_AUTOSAVE_DEBOUNCE_MS = 800");
    expect(inlineModal).toContain("onInputStart: () => this.cancelAutosave()");
    expect(inlineModal).toContain("onChange: () => this.scheduleAutosave()");
    expect(inlineModal).toContain('activeDocument.addEventListener("visibilitychange"');
    expect(inlineModal).toContain("void this.flushAutosave(true)");
    expect(main).toContain("let currentBlock = block");
    expect(embedProcessor).toContain("let currentSource = source");
    expect(embedProcessor).toContain("return outcome;");
  });

  it("keeps inline recognition captions in source without rendering them below the ink", () => {
    expect(embedProcessor).not.toContain("inkedmark-embed-caption");
    expect(embedProcessor).toContain("new InlineInkModal(plugin, editDoc, caption");
    expect(embedProcessor).toContain(
      "updateInlineBlockSource(currentSource, result.payload, result.caption)",
    );
  });
  it("wires PDF page memory through the surface and ink view", () => {
    expect(surface).toContain("onPageChange?(pageIndex: number)");
    expect(surface).toContain("restorePendingPage");
    expect(surface).toContain("this.doc.view.pageIndex");
    expect(inkView).toContain("onPageChange: (pageIndex) =>");
    expect(inkView).toContain("this.doc.view.pageIndex = pageIndex");
  });

  it("keeps the toolbar viewport-width and horizontally scrollable", () => {
    expect(toolbar).toContain('cls: "inkedmark-toolbar-scroll"');
    expect(styles).toMatch(/\.inkedmark-toolbar\s*{[\s\S]*?min-width:\s*0/);
    expect(styles).toMatch(/\.inkedmark-toolbar-scroll\s*{[\s\S]*?overflow-x:\s*auto/);
    expect(styles).toMatch(/\.inkedmark-toolbar-scroll\s*{[\s\S]*?touch-action:\s*pan-x/);
  });

  it("uses mutually-exclusive adjustment panels and free lasso sliders", () => {
    expect(toolbar).toContain("closeOtherAdjustmentPanels");
    expect(toolbar).not.toContain('closeOtherAdjustmentPanels("penbox")');
    const methodStart = toolbar.indexOf("private closeOtherAdjustmentPanels");
    const methodEnd = toolbar.indexOf("private closePageTemplatePanel", methodStart);
    expect(toolbar.slice(methodStart, methodEnd)).not.toContain("PenBox");
    expect(toolbar).toContain('["freehand", "Free lasso"]');
    expect(toolbar).not.toContain('["square", "Square"]');
    expect(toolbar).toContain("buildSelectionSlider");
    expect(toolbar).toContain("slider.min = String(min)");
    expect(toolbar).toContain("slider.max = String(max)");
  });

  it("places fixed paper-width choices beside paper color", () => {
    expect(toolbar).toContain('text: "Paper color"');
    expect(toolbar).toContain('text: "Paper width"');
    expect(toolbar).toContain("PAPER_WIDTH_PRESETS");
    expect(toolbar).not.toMatch(/inkedmark-page-width[^\n]*type:\s*"range"/);
  });

  it("exposes the document overview beside the paper controls", () => {
    expect(toolbar).toContain('"panel-right-open", "文档概览"');
    expect(toolbar).toContain("onToggleDocumentOverview");
    expect(styles).toContain(".inkedmark-document-overview.is-open");
    expect(styles).toContain(".inkedmark-page-indicator");
    expect(styles).toMatch(/\.inkedmark-document-overview-page\s*\{[\s\S]*?overflow:\s*hidden/);
    expect(styles).toMatch(
      /\.inkedmark-document-overview-page\s*\{[\s\S]*?height:\s*auto;[\s\S]*?min-height:\s*0/,
    );
    expect(styles).toMatch(
      /\.inkedmark-document-overview-page svg\s*\{[\s\S]*?height:\s*auto;[\s\S]*?overflow:\s*hidden;[\s\S]*?contain:\s*paint/,
    );
  });

  it("uses page-local thumbnail coordinates so adjacent pages cannot paint over each other", () => {
    expect(surface).toContain('svg.setAttribute("viewBox", `0 0 ${pageWidth} ${pageHeight}`)');
    expect(surface).toContain("stroke.pts[i] - pageLeft");
    expect(surface).toContain("stroke.pts[i + 1] - pageTop");
    expect(surface).toContain('svg.setAttribute("overflow", "hidden")');
  });

  it("persists bookmark names as the user types without rebuilding the active input", () => {
    expect(surface).toContain('name.addEventListener("input"');
    expect(surface).toContain("this.changed(false)");
    expect(surface).toContain('name.addEventListener("blur"');
  });

  it("compacts Obsidian chrome only while a inklayer leaf is active", () => {
    expect(main).toContain('workspace.on("active-leaf-change"');
    expect(main).toContain('classList.toggle("inkedmark-compact-chrome", activeInk)');
    expect(main).toContain('classList.remove("inkedmark-compact-chrome")');
    expect(styles).toContain(".is-mobile.inkedmark-compact-chrome");
    expect(styles).toContain("--inkedmark-compact-tab-height");
    expect(styles).toContain("--inkedmark-compact-view-header-height");
    expect(main).toContain("refreshCompactInkChrome");
  });

  it("exposes safe persisted controls for both host rows", () => {
    expect(settings).toContain('name: "inklayer tab bar height"');
    expect(settings).toContain('name: "inklayer title bar height"');
    expect(settings).toContain('key: "compactTabHeight"');
    expect(settings).toContain('key: "compactViewHeaderHeight"');
    expect(settings).toContain("MIN_COMPACT_TAB_HEIGHT");
    expect(settings).toContain("MAX_COMPACT_VIEW_HEADER_HEIGHT");
    expect(main).toContain("MIN_COMPACT_VIEW_BUTTON_SIZE");
    expect(styles).toMatch(/clickable-icon[\s\S]*?padding:\s*3px/);
  });
});
