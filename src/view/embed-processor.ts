/**
 * Inline rendering of handwriting in ordinary notes (§4.2, §15 phase 0.3/0.4).
 *
 * - ```inkedmark``` fenced blocks: a code-block processor decodes the payload and
 *   paints it onto a static, DPR-aware canvas, with a corner button that opens
 *   the block in `InlineInkModal`; edits are automatically written back into
 *   the fenced block (located via `getSectionInfo`, with a content-based
 *   fallback when the note moved underneath the render). Obsidian runs
 *   code-block processors in BOTH reading mode and Live Preview (when the block
 *   isn't being edited), so this covers both — pen input in place would fight
 *   the page's scrolling and be torn down on every file change.
 * - `![[*.ink.md]]` file embeds: a post-processor renders the referenced note's
 *   ink inline. Obsidian populates embeds asynchronously and can clobber our
 *   render in reading mode, so we re-paint via a bounded MutationObserver.
 */

import {
  MarkdownRenderChild,
  type MarkdownPostProcessorContext,
  Notice,
  normalizePath,
  type TFile,
  setIcon,
} from "obsidian";
import { DEFAULT_HIGHLIGHTER_ALPHA, INK_FILE_SUFFIX } from "../constants";
import { resolveStrokeColor } from "../canvas/ink-color";
import { outlineToSvgPath } from "../ink/freehand";
import {
  type Bounds,
  type InkDocument,
  emptyDocument,
  ensureDocumentPaper,
} from "../model/document";
import { isPageColorDark, pageLineColor, type PageTemplateConfigV1 } from "../model/page-template";
import {
  findInlineBlockForWrite,
  parseInlineBlock,
  replaceInlineBlock,
  updateInlineBlockSource,
} from "../model/inline-block";
import { SerializeError, decodeDocument, parseInkFile } from "../model/serialize";
import {
  InlineInkModal,
  type InlineInkResult,
  type InlineInkSaveOutcome,
  type InlineInkSaveProgress,
} from "./inline-ink-modal";
import { staticPreviewBounds, staticStrokeOutline } from "./embed-layout";
import type InkedMarkPlugin from "../main";

const MAX_DPR = 3;
const MAX_REPAINTS = 5;
const INLINE_WRITE_RETRY_DELAYS_MS = [0, 150, 500];
const inlineWriteQueues = new Map<string, Promise<void>>();

export function registerInkEmbeds(plugin: InkedMarkPlugin): void {
  // ```inkedmark``` fenced blocks (renders in reading mode AND live preview).
  plugin.registerMarkdownCodeBlockProcessor("inkedmark", (source, el, ctx) => {
    renderInlineBlock(plugin, source, el, ctx);
  });
  // ![[*.ink.md]] file embeds -> render the referenced note's ink inline.
  plugin.registerMarkdownPostProcessor((el, ctx) => {
    for (const embed of Array.from(el.querySelectorAll<HTMLElement>(".internal-embed"))) {
      if (embed.hasClass("inkedmark-fileembed")) continue;
      const src = embed.getAttribute("src");
      if (!src) continue;
      const file = plugin.app.metadataCache.getFirstLinkpathDest(src, ctx.sourcePath);
      if (!file || !file.name.endsWith(INK_FILE_SUFFIX)) continue;
      embed.addClass("inkedmark-fileembed");
      mountFileEmbed(plugin, embed, file, ctx);
    }
  });
}

/**
 * Paint the referenced note's ink into `embed`, and keep it painted: Obsidian
 * repopulates embeds asynchronously (especially in reading mode), so a bounded
 * MutationObserver re-paints if our content is clobbered. Tied to the render
 * lifecycle via a MarkdownRenderChild so the observer is disconnected on unload.
 */
function mountFileEmbed(
  plugin: InkedMarkPlugin,
  embed: HTMLElement,
  file: TFile,
  ctx: MarkdownPostProcessorContext,
): void {
  let repaints = 0;
  const observer = new MutationObserver(() => {
    if (repaints >= MAX_REPAINTS) {
      observer.disconnect();
      return;
    }
    if (!embed.querySelector(".inkedmark-embed-title")) {
      repaints++;
      void paint();
    }
  });

  const paint = async (): Promise<void> => {
    observer.disconnect();
    embed.empty();
    embed.createEl("a", {
      cls: "inkedmark-embed-title internal-link",
      text: file.basename,
      href: file.path,
    });
    try {
      const { doc } = parseInkFile(await plugin.app.vault.cachedRead(file));
      if (doc) {
        ensureDocumentPaper(
          doc,
          plugin.settings.paperTemplate,
          plugin.settings.paperTemplateSpacing,
          plugin.settings.paperColor,
        );
      }
      const bounds = doc ? staticPreviewBounds(doc) : null;
      if (doc && bounds) drawStatic(embed, doc, bounds);
      else embed.createDiv({ cls: "inkedmark-embed-empty", text: "No handwriting yet" });
    } catch {
      embed.createDiv({ cls: "inkedmark-embed-empty", text: "Could not load handwriting" });
    }
    observer.observe(embed, { childList: true });
  };

  const child = new MarkdownRenderChild(embed);
  child.onunload = () => observer.disconnect();
  ctx.addChild(child);
  void paint();
}

function renderInlineBlock(
  plugin: InkedMarkPlugin,
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
): void {
  const container = el.createDiv({ cls: "inkedmark-embed inkedmark-embed-editable" });
  const { caption, payload } = parseInlineBlock(source);

  let doc: InkDocument | null = null;
  let unreadable = false;
  if (payload) {
    try {
      doc = decodeDocument(payload);
    } catch (error) {
      if (!(error instanceof SerializeError)) throw error;
      unreadable = true;
    }
  }
  const bounds = doc ? staticPreviewBounds(doc) : null;
  if (doc && bounds) {
    ensureDocumentPaper(
      doc,
      plugin.settings.paperTemplate,
      plugin.settings.paperTemplateSpacing,
      plugin.settings.paperColor,
    );
    drawStatic(container, doc, bounds);
  } else {
    container.createDiv({
      cls: "inkedmark-embed-empty",
      text: unreadable
        ? "Unreadable handwriting block"
        : "Empty handwriting block — tap the corner icon to draw",
    });
  }
  // Keep the recognized caption in the fenced block for search and code-level loading,
  // but do not render it beneath the handwriting preview.

  // An unreadable payload is never overwritten: editing would replace ink we
  // failed to decode. The user can still fix or delete the block in source.
  if (unreadable) return;
  // Same affordance as Obsidian's own file embeds (the corner "open" arrows).
  const edit = container.createEl("button", { cls: "inkedmark-embed-edit clickable-icon" });
  setIcon(edit, "maximize-2");
  edit.setAttribute("aria-label", "Edit handwriting");
  // Keep the press inside the widget: in Live Preview a press that reaches
  // CodeMirror moves the cursor into the block and unmounts this render before
  // `click` fires (mouse on desktop, touch/pointer on mobile).
  for (const type of ["mousedown", "pointerdown", "touchstart", "touchend"] as const) {
    edit.addEventListener(type, (event) => event.stopPropagation());
  }
  edit.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      // Re-decode for the editor so a cancelled session can't leave the rendered
      // (shared) document mutated.
      let editDoc: InkDocument;
      try {
        editDoc = payload ? decodeDocument(payload) : emptyDocument(plugin.settings.paperWidth);
      } catch {
        editDoc = emptyDocument(plugin.settings.paperWidth);
      }
      // Capture the section position now: after the modal closes the element may
      // already be detached (Live Preview re-renders eagerly).
      const info = ctx.getSectionInfo(el);
      const hint = info ? { lineStart: info.lineStart, lineEnd: info.lineEnd } : undefined;
      let currentSource = source;
      new InlineInkModal(plugin, editDoc, caption, async (result, onProgress) => {
        const outcome = await writeInlineBlock(
          plugin,
          ctx.sourcePath,
          currentSource,
          hint,
          result,
          onProgress,
        );
        if (outcome.saved && outcome.status !== "recovery") {
          currentSource =
            outcome.source ?? updateInlineBlockSource(currentSource, result.payload, result.caption);
        }
        return outcome;
      }).open();
    } catch (error) {
      // Mobile has no console within reach; make a failure visible.
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`inklayer: couldn't open the handwriting editor — ${message}`, 8000);
    }
  });
}

/**
 * Persist an edited inline block. The operation is serialized per note because
 * Obsidian can have more than one renderer or modal attempting a Vault write.
 */
async function writeInlineBlock(
  plugin: InkedMarkPlugin,
  sourcePath: string,
  source: string,
  hint: { lineStart: number; lineEnd: number } | undefined,
  result: InlineInkResult,
  onProgress?: InlineInkSaveProgress,
): Promise<InlineInkSaveOutcome> {
  return queueInlineWrite(sourcePath, async () => {
    let lastReason = "block not found";
    for (let attempt = 0; attempt < INLINE_WRITE_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) onProgress?.("Retrying save");
      const delay = INLINE_WRITE_RETRY_DELAYS_MS[attempt];
      if (delay > 0) await wait(delay);
      const outcome = await tryWriteInlineBlock(plugin, sourcePath, source, hint, result);
      if (outcome.saved) return outcome;
      lastReason = outcome.reason ?? lastReason;
    }

    const recoveryPath = await writeInlineRecovery(plugin, sourcePath, result, lastReason);
    if (recoveryPath) {
      new Notice(
        `inklayer: the note changed while saving. Your latest drawing was saved to ${recoveryPath}.`,
        10000,
      );
      return { saved: true, status: "recovery" };
    }
    new Notice(
      "inklayer: couldn't find the handwriting block after retries. " +
        "Your drawing was not written to the note and no recovery copy could be created.",
      10000,
    );
    return { saved: false, status: "failed" };
  });
}

interface InlineWriteAttempt {
  saved: boolean;
  reason?: string;
  source?: string;
}

async function tryWriteInlineBlock(
  plugin: InkedMarkPlugin,
  sourcePath: string,
  source: string,
  hint: { lineStart: number; lineEnd: number } | undefined,
  result: InlineInkResult,
): Promise<InlineWriteAttempt> {
  const file = plugin.app.vault.getFileByPath(sourcePath);
  if (!file) return { saved: false, reason: "note unavailable" };

  let written = false;
  let strategy: string | undefined;
  let writtenSource: string | undefined;
  await plugin.app.vault.process(file, (data) => {
    const match = findInlineBlockForWrite(data, source, hint);
    if (!match) return data;
    written = true;
    strategy = match.strategy;
    // Use the block currently in the file as the base. This preserves harmless
    // caption/formatting edits made by the host while replacing only ink data.
    const inner = updateInlineBlockSource(match.block.source, result.payload, result.caption);
    writtenSource = inner;
    return replaceInlineBlock(data, match.range, inner);
  });

  if (written) {
    if (strategy !== "exact-source") {
      console.debug(`inklayer: inline save relocated via ${strategy}`, { sourcePath });
    }
    return { saved: true, source: writtenSource };
  }
  return { saved: false, reason: "handwriting block locator miss" };
}

function queueInlineWrite<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = inlineWriteQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  inlineWriteQueues.set(key, marker);
  void marker.finally(() => {
    if (inlineWriteQueues.get(key) === marker) inlineWriteQueues.delete(key);
  });
  return run;
}

async function writeInlineRecovery(
  plugin: InkedMarkPlugin,
  sourcePath: string,
  result: InlineInkResult,
  reason: string,
): Promise<string | null> {
  const vault = plugin.app.vault;
  const file = vault.getFileByPath(sourcePath);
  const parent = file?.parent?.path && file.parent.path !== "/" ? `${file.parent.path}/` : "";
  const folder = normalizePath(`${parent}.mathink-recovery`);
  try {
    if (!vault.getAbstractFileByPath(folder)) {
      try {
        await vault.createFolder(folder);
      } catch (error) {
        // Another note can create the shared recovery folder concurrently.
        if (!vault.getAbstractFileByPath(folder)) throw error;
      }
    }
    const base = (file?.basename ?? "inline-handwriting").replace(/[\\/:*?"<>|]/g, "_");
    const recoveryPath = normalizePath(
      `${folder}/${base}-${new Date().toISOString().replace(/[.:]/g, "-")}.md`,
    );
    const caption = result.caption ?? "";
    const content =
      "# inklayer inline handwriting recovery\n\n" +
      `- Source note: ${sourcePath}\n` +
      `- Saved at: ${new Date().toISOString()}\n` +
      `- Reason: ${reason}\n\n` +
      "```inkedmark\n" +
      `caption: ${caption}\n` +
      `${result.payload}\n` +
      "```\n";
    await vault.create(recoveryPath, content);
    return recoveryPath;
  } catch (error) {
    console.error("inklayer: unable to create inline recovery copy", error);
    return null;
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function drawStatic(container: HTMLElement, doc: InkDocument, bounds: Bounds): void {
  const worldW = bounds.maxX - bounds.minX;
  const worldH = bounds.maxY - bounds.minY;
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);

  const canvas = container.createEl("canvas", { cls: "inkedmark-embed-canvas" });
  canvas.width = Math.max(1, Math.round(worldW * dpr));
  canvas.height = Math.max(1, Math.round(worldH * dpr));
  canvas.setCssStyles({ width: `${Math.round(worldW)}px` });

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, -bounds.minX * dpr, -bounds.minY * dpr);

  const darkTheme = activeDocument.body.classList.contains("theme-dark");
  const paperDark = doc.paper ? isPageColorDark(doc.paper.color, darkTheme) : darkTheme;
  if (doc.paper) drawStaticPaper(ctx, doc.paper, bounds, darkTheme);

  for (const region of doc.regions) {
    for (const stroke of region.strokes) {
      const outline = staticStrokeOutline(stroke);
      const path = outlineToSvgPath(outline);
      if (!path) continue;
      ctx.save();
      if (stroke.tool === "highlighter") {
        ctx.globalAlpha = stroke.style?.opacity ?? DEFAULT_HIGHLIGHTER_ALPHA;
        ctx.globalCompositeOperation = "multiply";
      }
      ctx.fillStyle = resolveStrokeColor(
        stroke.style?.color ?? stroke.color,
        stroke.tool,
        paperDark,
      );
      ctx.fill(new Path2D(path));
      ctx.restore();
    }
  }
}

function drawStaticPaper(
  ctx: CanvasRenderingContext2D,
  paper: PageTemplateConfigV1,
  bounds: Bounds,
  darkTheme: boolean,
): void {
  const minX = bounds.minX;
  const maxX = bounds.maxX;
  const minY = bounds.minY;
  const maxY = bounds.maxY;
  const firstLine = (min: number, origin: number): number =>
    origin + Math.ceil((min - origin) / paper.spacing) * paper.spacing;

  ctx.save();
  const themePaper =
    getComputedStyle(activeDocument.body).getPropertyValue("--background-primary").trim() ||
    (darkTheme ? "#1e1e1e" : "#ffffff");
  ctx.fillStyle = paper.color === "theme" ? themePaper : paper.color;
  ctx.fillRect(minX, minY, maxX - minX, maxY - minY);
  if (paper.template === "plain") {
    ctx.restore();
    return;
  }
  ctx.strokeStyle = pageLineColor(paper.color, darkTheme);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let y = firstLine(minY, paper.originY); y <= maxY; y += paper.spacing) {
    ctx.moveTo(minX, y);
    ctx.lineTo(maxX, y);
  }
  if (paper.template === "grid") {
    for (let x = firstLine(minX, paper.originX); x <= maxX; x += paper.spacing) {
      ctx.moveTo(x, minY);
      ctx.lineTo(x, maxY);
    }
  }
  ctx.stroke();
  ctx.restore();
}
