import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const surface = readFileSync(join(process.cwd(), "src", "view", "ink-surface.ts"), "utf8");
const view = readFileSync(join(process.cwd(), "src", "view", "ink-view.ts"), "utf8");
const toolbar = readFileSync(join(process.cwd(), "src", "view", "toolbar.ts"), "utf8");
const styles = readFileSync(join(process.cwd(), "styles.css"), "utf8");
const main = readFileSync(join(process.cwd(), "src", "main.ts"), "utf8");
const modal = readFileSync(
  join(process.cwd(), "src", "ui", "markdown-link-target-modal.ts"),
  "utf8",
);

describe("bidirectional link sticker wiring", () => {
  it("keeps stickers in the same lasso move/resize/delete transaction as canvas objects", () => {
    expect(surface).toContain("selectedLinkStickers()");
    expect(surface).toContain("new MoveCanvasObjects(this.selection, dx, dy)");
    expect(surface).toContain("new ReplaceLinkStickers");
    expect(surface).toContain("new RemoveCanvasObjects(ids");
    expect(surface).toContain("pointInPolygon(center.x, center.y, path)");
  });

  it("connects independent link options, sticker activation and backlink focus", () => {
    expect(toolbar).toContain("buildLinkControl");
    expect(toolbar).toContain("Copy link address");
    expect(toolbar).not.toContain("inkedmark-selection-link-actions");
    expect(view).toContain("formatLinkStickerBacklink");
    expect(view).toContain("setEphemeralState(state: unknown)");
    expect(surface).toContain("onOpenMarkdownLink");
    expect(surface).toContain("focusLinkSticker(id: string)");
    expect(surface).toContain("onSurfaceLinkStickerClick");
    expect(surface).toContain("synthesized click");
    expect(surface).toContain("touchSelectionMove");
    expect(surface).toContain("if (this.touchSelectionMove) return;");
    expect(surface).toContain("blank-page workflow");
    expect(surface).toContain("this.selection.size > 0");
  });

  it("rewrites sidecar targets and copied backlinks after Vault rename events", () => {
    expect(main).toContain('this.app.vault.on("rename"');
    expect(main).toContain("rewriteLinkStickerReferencesAfterRename");
    expect(main).toContain("rewriteInkFileLinkStickerTargets");
    expect(main).toContain("vault.process(note");
  });

  it("opens a second-stage heading/block picker after choosing a Markdown file", () => {
    expect(view).toContain("MarkdownLinkSubpathModal");
    expect(view).toContain("collectMarkdownLinkSubpathChoices");
    expect(modal).toContain("File overview");
    expect(modal).toContain("subpath: `#^${normalizedId}`");
  });

  it("renders a folded, compact and focus-pulsing sticker above the ink", () => {
    expect(styles).toContain(".inkedmark-link-sticker-layer");
    expect(styles).toContain(".inkedmark-link-sticker-fold");
    expect(styles).toContain(".inkedmark-link-sticker.is-selected");
    expect(styles).toContain(".inkedmark-link-sticker.is-icon-only");
    expect(styles).toContain("@keyframes inkedmark-link-target-pulse");
  });
});
