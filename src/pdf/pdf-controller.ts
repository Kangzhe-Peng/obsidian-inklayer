import type { App, TFile } from "obsidian";
import {
  DEFAULT_PDF_PAGE_GAP,
  PDF_SOURCE_VERSION,
  type PdfPageGeometryV1,
  type PdfOutlineEntry,
  type PdfSourceV1,
} from "../model/pdf-document";
import type { PagedBackgroundRenderProvider } from "../view/paged-background";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import type * as PdfJsModule from "pdfjs-dist/legacy/build/pdf.mjs";

const PDF_RENDER_MAX_DPR = 2;
const PDF_RENDER_MAX_PIXELS = 16_000_000;
const PAGE_METADATA_CONCURRENCY = 8;

let pdfJsPromise: Promise<typeof PdfJsModule> | null = null;

export async function configurePdfWorker(app: App, pluginId: string): Promise<void> {
  const pdfjs = await loadPdfJs();
  const workerPath = `${app.vault.configDir}/plugins/${pluginId}/pdf.worker.min.mjs`.replace(
    /\\/g,
    "/",
  );
  pdfjs.GlobalWorkerOptions.workerSrc = app.vault.adapter.getResourcePath(workerPath);
}

async function loadPdfJs(): Promise<typeof PdfJsModule> {
  pdfJsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfJsPromise;
}

async function mapConcurrent<T>(
  count: number,
  concurrency: number,
  run: (index: number) => Promise<T>,
): Promise<T[]> {
  const output = new Array<T>(count);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(count, concurrency) }, async () => {
    while (cursor < count) {
      const index = cursor++;
      output[index] = await run(index);
    }
  });
  await Promise.all(workers);
  return output;
}

function pageGeometry(page: PDFPageProxy, index: number): PdfPageGeometryV1 {
  const viewport = page.getViewport({ scale: 1, rotation: page.rotate });
  const view = page.view;
  return {
    index,
    width: viewport.width,
    height: viewport.height,
    rotation: ((page.rotate % 360) + 360) % 360,
    view: [view[0] ?? 0, view[1] ?? 0, view[2] ?? viewport.width, view[3] ?? viewport.height],
    userUnit: page.userUnit,
  };
}

interface RawOutlineEntry {
  title: string;
  dest: string | unknown[] | null;
  items: RawOutlineEntry[];
}

interface PdfReference {
  num: number;
  gen: number;
}

function isPdfReference(value: unknown): value is PdfReference {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PdfReference>;
  return Number.isInteger(candidate.num) && Number.isInteger(candidate.gen);
}

async function outlineDestinationPage(
  pdf: PDFDocumentProxy,
  destination: string | unknown[] | null,
): Promise<number | null> {
  const resolved =
    typeof destination === "string" ? await pdf.getDestination(destination) : destination;
  const target = resolved?.[0];
  if (typeof target === "number" && Number.isInteger(target)) return target;
  if (!isPdfReference(target)) return null;
  try {
    return await pdf.getPageIndex(target);
  } catch {
    return null;
  }
}

async function resolveOutline(
  pdf: PDFDocumentProxy,
  entries: readonly RawOutlineEntry[],
): Promise<PdfOutlineEntry[]> {
  return Promise.all(
    entries.map(async (entry) => ({
      title: entry.title.trim() || "未命名标题",
      pageIndex: await outlineDestinationPage(pdf, entry.dest),
      children: await resolveOutline(pdf, entry.items ?? []),
    })),
  );
}

/** Open a vault PDF once and expose both its exact page geometry and lazy renderer. */
export class PdfDocumentController implements PagedBackgroundRenderProvider {
  private constructor(
    private readonly pdf: PDFDocumentProxy,
    readonly source: PdfSourceV1,
    readonly outline: readonly PdfOutlineEntry[],
  ) {}

  static async open(app: App, file: TFile): Promise<PdfDocumentController> {
    const pdfjs = await loadPdfJs();
    const bytes = new Uint8Array(await app.vault.readBinary(file));
    const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: true });
    const pdf = await loadingTask.promise;
    const pages = await mapConcurrent(pdf.numPages, PAGE_METADATA_CONCURRENCY, async (index) => {
      const page = await pdf.getPage(index + 1);
      return pageGeometry(page, index);
    });
    const rawOutline = await pdf.getOutline();
    const outline = await resolveOutline(pdf, (rawOutline ?? []) as RawOutlineEntry[]);
    return new PdfDocumentController(
      pdf,
      {
        version: PDF_SOURCE_VERSION,
        path: file.path,
        fingerprint: pdf.fingerprints[0] ?? "",
        pageGap: DEFAULT_PDF_PAGE_GAP,
        pages,
      },
      outline,
    );
  }

  async renderPage(
    pageIndex: number,
    scale: number,
    devicePixelRatio: number,
    signal: AbortSignal,
  ): Promise<HTMLCanvasElement> {
    const page = await this.pdf.getPage(pageIndex + 1);
    if (signal.aborted) throw new DOMException("PDF render cancelled", "AbortError");
    const geometry = this.source.pages[pageIndex];
    if (!geometry) throw new Error(`PDF page ${pageIndex + 1} is missing`);
    let outputScale = Math.max(0.1, scale) * Math.min(PDF_RENDER_MAX_DPR, devicePixelRatio || 1);
    const requestedPixels = geometry.width * geometry.height * outputScale * outputScale;
    if (requestedPixels > PDF_RENDER_MAX_PIXELS) {
      outputScale *= Math.sqrt(PDF_RENDER_MAX_PIXELS / requestedPixels);
    }
    const viewport = page.getViewport({ scale: outputScale, rotation: geometry.rotation });
    // A detached scratch canvas must not be appended to an Obsidian container.
    // eslint-disable-next-line -- the Obsidian helper creates attached elements
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Canvas 2D context is unavailable");
    let task: RenderTask | null = null;
    const cancel = (): void => task?.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      task = page.render({ canvas, canvasContext: context, viewport, background: "#ffffff" });
      if (signal.aborted) task.cancel();
      await task.promise;
      return canvas;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  destroy(): void {
    void this.pdf.destroy();
  }
}
