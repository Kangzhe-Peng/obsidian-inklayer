/**
 * Pure sync rules between a region's recognized/typed text and the markdown
 * body (§5, §7). A managed section is delimited by HTML-comment markers so
 * automated writes (future HWR) update only that section and never touch the
 * user's own prose. In v1 the user edits the body directly; these helpers are
 * the seam a recognition provider writes through.
 *
 * No DOM, no Obsidian.
 */

export const SECTION_OPEN = "<!--inkedmark-text-->";
export const SECTION_CLOSE = "<!--/inkedmark-text-->";

const SECTION_RE = /\n*<!--inkedmark-text-->\n?([\s\S]*?)\n?<!--\/inkedmark-text-->\n?/;

/** The text inside the managed section, or null if there is none. */
export function readTextSection(body: string): string | null {
  const match = SECTION_RE.exec(body);
  return match ? match[1] : null;
}

/**
 * Upsert the managed section with `text` (removing it when `text` is blank),
 * preserving all other body content verbatim.
 */
export function writeTextSection(body: string, text: string): string {
  const match = SECTION_RE.exec(body);
  const trimmed = text.trim();

  if (match) {
    const before = body.slice(0, match.index);
    const after = body.slice(match.index + match[0].length);
    if (trimmed === "") return joinBody(before, after);
    return `${before}\n\n${SECTION_OPEN}\n${text}\n${SECTION_CLOSE}\n${after}`.replace(
      /\n{3,}/g,
      "\n\n",
    );
  }

  if (trimmed === "") return body;
  const base = body.replace(/\s+$/, "");
  const sep = base.length > 0 ? "\n\n" : "";
  return `${base}${sep}${SECTION_OPEN}\n${text}\n${SECTION_CLOSE}\n`;
}

function pageSectionRe(pageNumber: number): RegExp {
  return new RegExp(
    `\\n*<!--inkedmark-page:${pageNumber}-->\\n## Page ${pageNumber}\\n+([\\s\\S]*?)\\n<!--\\/inkedmark-page:${pageNumber}-->\\n*`,
  );
}

const ANY_PAGE_SECTION_RE =
  /<!--inkedmark-page:(\d+)-->\n## Page \1\n+([\s\S]*?)\n<!--\/inkedmark-page:\1-->/g;

/** Read every managed page transcription keyed by its one-based page number. */
export function readPageTextSections(body: string): Record<string, string> {
  const managed = readTextSection(body);
  if (managed === null) return {};
  return Object.fromEntries(
    Array.from(managed.matchAll(ANY_PAGE_SECTION_RE)).map((match) => [match[1], match[2].trim()]),
  );
}

/** True when the managed section contains legacy whole-note text outside page blocks. */
export function hasLegacyTextSection(body: string): boolean {
  const managed = readTextSection(body);
  if (managed === null) return false;
  return managed.replace(ANY_PAGE_SECTION_RE, "").trim().length > 0;
}

/** Replace the managed section with only ordered page blocks. */
export function writePagedTextSections(
  body: string,
  pages: Readonly<Record<string, string>>,
): string {
  const blocks = Object.entries(pages)
    .map(([page, text]) => ({ page: Math.max(1, Math.floor(Number(page))), text: text.trim() }))
    .filter((item) => Number.isFinite(item.page) && item.text.length > 0)
    .sort((left, right) => left.page - right.page)
    .map(
      ({ page, text }) =>
        `<!--inkedmark-page:${page}-->\n## Page ${page}\n\n${text}\n<!--/inkedmark-page:${page}-->`,
    );
  return writeTextSection(body, blocks.join("\n\n"));
}

/** Read one page-specific transcription from the managed text section. */
export function readPageTextSection(body: string, pageNumber: number): string | null {
  const managed = readTextSection(body);
  if (managed === null) return null;
  const match = pageSectionRe(Math.max(1, Math.floor(pageNumber))).exec(managed);
  return match ? match[1].trim() : null;
}

/**
 * Upsert one page-specific transcription while preserving other pages, legacy
 * whole-note text, and all prose outside the managed text section.
 */
export function writePageTextSection(body: string, pageNumber: number, text: string): string {
  const page = Math.max(1, Math.floor(pageNumber));
  const existing = readTextSection(body) ?? "";
  const withoutPage = existing.replace(pageSectionRe(page), "\n").trim();
  const trimmed = text.trim();
  if (!trimmed) return writeTextSection(body, withoutPage);

  const block =
    `<!--inkedmark-page:${page}-->\n` +
    `## Page ${page}\n\n${text}\n` +
    `<!--/inkedmark-page:${page}-->`;
  // Recognition may finish in any order (for example page 4, then page 2).
  // Insert before the first higher-numbered managed page so visible text stays
  // in document order without relying on request or response completion order.
  const higherPage = Array.from(withoutPage.matchAll(ANY_PAGE_SECTION_RE)).find(
    (match) => Number(match[1]) > page,
  );
  let next: string;
  if (higherPage?.index !== undefined) {
    const before = withoutPage.slice(0, higherPage.index).trimEnd();
    const after = withoutPage.slice(higherPage.index).trimStart();
    next = `${before ? `${before}\n\n` : ""}${block}\n\n${after}`;
  } else {
    next = withoutPage ? `${withoutPage}\n\n${block}` : block;
  }
  return writeTextSection(body, next);
}

function joinBody(before: string, after: string): string {
  const merged = `${before.replace(/\s+$/, "")}\n${after.replace(/^\s+/, "")}`;
  return merged.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
}
