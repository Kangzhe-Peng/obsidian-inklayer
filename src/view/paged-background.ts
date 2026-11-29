import {
  visiblePdfPageRange,
  type PdfOutlineEntry,
  type PdfPageLayout,
} from "../model/pdf-document";

export interface PagedBackgroundRenderProvider {
  readonly outline?: readonly PdfOutlineEntry[];
  renderPage(
    pageIndex: number,
    scale: number,
    devicePixelRatio: number,
    signal: AbortSignal,
  ): Promise<HTMLCanvasElement>;
  destroy(): void;
}

interface PageEntry {
  canvas: HTMLCanvasElement;
  renderedScale: number;
  renderedDpr: number;
  renderRevision: number;
  abort: AbortController | null;
}

interface LayerViewport {
  scrollY: number;
  scale: number;
  surfaceHeight: number;
  offsetX: number;
  dpr: number;
}

const CACHE_LIMIT = 6;
const RERENDER_DELAY_MS = 120;

/**
 * DOM-only lazy page layer shared by PDF mode.
 *
 * Existing page bitmaps are CSS-scaled immediately during pinch zoom; the
 * expensive PDF rerender is delayed until the scale settles. This keeps PDF
 * work off the wet-ink path while still replacing the temporary scaled image
 * with a sharp one shortly afterwards.
 */
export class PagedBackgroundLayer {
  private readonly entries = new Map<number, PageEntry>();
  private provider: PagedBackgroundRenderProvider | null = null;
  private layout: PdfPageLayout | null = null;
  private viewport: LayerViewport | null = null;
  private rerenderTimer = 0;

  constructor(private readonly host: HTMLElement) {}

  setProvider(provider: PagedBackgroundRenderProvider | null): void {
    if (provider === this.provider) return;
    this.cancelRenders();
    this.provider?.destroy();
    this.provider = provider;
    this.clearEntries();
    if (provider) this.renderVisible(true);
  }

  update(layout: PdfPageLayout | null, viewport: LayerViewport): void {
    this.layout = layout;
    this.viewport = viewport;
    this.host.toggleClass("is-active", layout !== null);
    if (!layout) {
      for (const entry of this.entries.values()) entry.canvas.setCssStyles({ display: "none" });
      return;
    }
    const bottom = viewport.scrollY + viewport.surfaceHeight / (viewport.scale || 1);
    const range = visiblePdfPageRange(layout, viewport.scrollY, bottom, 1);
    const live = new Set<number>();
    if (range) {
      for (let index = range.first; index <= range.last; index++) live.add(index);
    }
    for (const [index, entry] of this.entries) {
      entry.canvas.style.display = live.has(index) ? "block" : "none";
    }
    for (const index of live) {
      const page = layout.pages[index];
      if (!page) continue;
      const entry = this.ensureEntry(index);
      entry.canvas.setCssStyles({
        display: "block",
        left: `${viewport.offsetX + page.x * viewport.scale}px`,
        top: `${(page.y - viewport.scrollY) * viewport.scale}px`,
        width: `${page.width * viewport.scale}px`,
        height: `${page.height * viewport.scale}px`,
      });
      if (entry.renderedScale === 0) void this.renderEntry(index, entry);
    }
    this.evict(live);
    this.scheduleSharpRerender();
  }

  private ensureEntry(index: number): PageEntry {
    const existing = this.entries.get(index);
    if (existing) return existing;
    const canvas = this.host.createEl("canvas", { cls: "inkedmark-pdf-page" });
    canvas.setAttribute("aria-label", `PDF page ${index + 1}`);
    const entry: PageEntry = {
      canvas,
      renderedScale: 0,
      renderedDpr: 0,
      renderRevision: 0,
      abort: null,
    };
    this.entries.set(index, entry);
    return entry;
  }

  private scheduleSharpRerender(): void {
    window.clearTimeout(this.rerenderTimer);
    this.rerenderTimer = window.setTimeout(() => this.renderVisible(false), RERENDER_DELAY_MS);
  }

  private renderVisible(force: boolean): void {
    if (!this.provider || !this.layout || !this.viewport) return;
    const bottom = this.viewport.scrollY + this.viewport.surfaceHeight / (this.viewport.scale || 1);
    const range = visiblePdfPageRange(this.layout, this.viewport.scrollY, bottom, 1);
    if (!range) return;
    for (let index = range.first; index <= range.last; index++) {
      const entry = this.entries.get(index);
      if (!entry) continue;
      const scaleChanged = Math.abs(entry.renderedScale - this.viewport.scale) > 0.001;
      const dprChanged = Math.abs(entry.renderedDpr - this.viewport.dpr) > 0.001;
      if (force || scaleChanged || dprChanged) void this.renderEntry(index, entry);
    }
  }

  private async renderEntry(index: number, entry: PageEntry): Promise<void> {
    const provider = this.provider;
    const viewport = this.viewport;
    if (!provider || !viewport) return;
    entry.abort?.abort();
    const abort = new AbortController();
    const revision = ++entry.renderRevision;
    entry.abort = abort;
    entry.canvas.addClass("is-loading");
    entry.canvas.removeClass("is-error");
    try {
      const rendered = await provider.renderPage(index, viewport.scale, viewport.dpr, abort.signal);
      if (abort.signal.aborted || revision !== entry.renderRevision) return;
      entry.canvas.width = rendered.width;
      entry.canvas.height = rendered.height;
      const context = entry.canvas.getContext("2d", { alpha: false });
      if (!context) return;
      context.drawImage(rendered, 0, 0);
      entry.renderedScale = viewport.scale;
      entry.renderedDpr = viewport.dpr;
      entry.canvas.removeClass("is-loading");
      entry.canvas.removeClass("is-error");
    } catch (error) {
      if (!abort.signal.aborted) {
        entry.canvas.removeClass("is-loading");
        entry.canvas.addClass("is-error");
        console.error(`inklayer: failed to render PDF page ${index + 1}`, error);
      }
    } finally {
      if (entry.abort === abort) entry.abort = null;
    }
  }

  private evict(live: ReadonlySet<number>): void {
    if (this.entries.size <= CACHE_LIMIT) return;
    const center = live.size ? [...live].reduce((sum, value) => sum + value, 0) / live.size : 0;
    const candidates = [...this.entries.keys()]
      .filter((index) => !live.has(index))
      .sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
    while (this.entries.size > CACHE_LIMIT && candidates.length > 0) {
      const index = candidates.shift();
      if (index === undefined) break;
      const entry = this.entries.get(index);
      if (!entry) continue;
      entry.abort?.abort();
      entry.canvas.remove();
      this.entries.delete(index);
    }
  }

  private cancelRenders(): void {
    window.clearTimeout(this.rerenderTimer);
    this.rerenderTimer = 0;
    for (const entry of this.entries.values()) {
      entry.abort?.abort();
      entry.abort = null;
    }
  }

  private clearEntries(): void {
    for (const entry of this.entries.values()) entry.canvas.remove();
    this.entries.clear();
  }

  destroy(): void {
    this.cancelRenders();
    this.provider?.destroy();
    this.provider = null;
    this.clearEntries();
  }
}
