/** Sequential, page-scoped recognition orchestration with no Obsidian or DOM imports. */

import { strokeListContentHash, type Stroke } from "../model/document";
import type { RecognitionProvider } from "./provider";

export interface PageRecognitionInput {
  pageNumber: number;
  strokes: Stroke[];
}

export interface PageRecognitionUpdate {
  pageNumber: number;
  text: string;
  hash: string;
}

export interface PageRecognitionFailure {
  pageNumber: number;
  message: string;
}

export interface PageRecognitionBatchResult {
  updates: PageRecognitionUpdate[];
  skipped: number[];
  failures: PageRecognitionFailure[];
}

/**
 * Recognize pages strictly in order. Empty pages become successful blank updates
 * without a provider call; unchanged hashes are skipped unless `force` is true.
 */
export async function recognizePagesSequentially(
  provider: RecognitionProvider,
  pages: readonly PageRecognitionInput[],
  previousHashes: Readonly<Record<string, string>> = {},
  options: {
    force?: boolean;
    onPageStart?: (pageNumber: number, ordinal: number, total: number) => void;
    onProgress?: (pageNumber: number, message: string) => void;
  } = {},
): Promise<PageRecognitionBatchResult> {
  const updates: PageRecognitionUpdate[] = [];
  const skipped: number[] = [];
  const failures: PageRecognitionFailure[] = [];

  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    const hash = strokeListContentHash(page.strokes);
    if (!options.force && previousHashes[String(page.pageNumber)] === hash) {
      skipped.push(page.pageNumber);
      continue;
    }
    if (page.strokes.length === 0) {
      updates.push({ pageNumber: page.pageNumber, text: "", hash });
      continue;
    }

    options.onPageStart?.(page.pageNumber, index + 1, pages.length);
    try {
      const result = await provider.recognize({
        strokes: page.strokes,
        pageNumber: page.pageNumber,
        onProgress: (message) => options.onProgress?.(page.pageNumber, message),
      });
      const text = result.text.trim();
      if (!text) throw new Error("recognition returned no transcription");
      updates.push({ pageNumber: page.pageNumber, text, hash });
    } catch (error) {
      failures.push({
        pageNumber: page.pageNumber,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { updates, skipped, failures };
}
