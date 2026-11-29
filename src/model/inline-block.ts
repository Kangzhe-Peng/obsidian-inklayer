/**
 * Parsing for the inline ```inkedmark``` fenced block (§4.2):
 *
 *   ```inkedmark
 *   caption: Quick margin sketch
 *   v1:<base64(deflate(strokeDocJSON))>
 *   ```
 *
 * Pure: no DOM, no Obsidian. The `caption:` line is the searchable text for the
 * inline block; the `v<n>:` line is the stroke payload (see serialize.ts).
 */

export interface InlineBlock {
  caption: string | null;
  payload: string | null;
}

export function parseInlineBlock(source: string): InlineBlock {
  let caption: string | null = null;
  let payload: string | null = null;

  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (payload === null && /^v\d+:/.test(line)) {
      payload = line;
      continue;
    }
    if (caption === null) {
      const m = /^caption:\s*(.*)$/i.exec(line);
      if (m) {
        caption = m[1].trim() || null;
        continue;
      }
    }
  }

  return { caption, payload };
}

export interface LocatedInlineBlock extends InlineBlock {
  source: string;
  innerStart: number;
  innerEnd: number;
  lineStart: number;
  lineEnd: number;
  payloadOccurrence: number;
}

export type InlineBlockMatchStrategy =
  | "exact-source"
  | "payload"
  | "payload-caption"
  | "payload-hint";

export interface InlineBlockWriteMatch {
  range: BlockRange;
  block: LocatedInlineBlock;
  strategy: InlineBlockMatchStrategy;
}

/** Scan fenced inklayer blocks without decoding or changing their payloads. */
export function scanInlineBlocks(note: string): LocatedInlineBlock[] {
  const rows: Array<{ text: string; start: number; contentEnd: number; end: number }> = [];
  const regex = /[^\r\n]*(?:\r\n|\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(note))) {
    if (!match[0] && match.index === note.length) break;
    const newlineLength = match[0].endsWith("\r\n") ? 2 : match[0].endsWith("\n") ? 1 : 0;
    rows.push({
      text: match[0].slice(0, match[0].length - newlineLength),
      start: match.index,
      contentEnd: match.index + match[0].length - newlineLength,
      end: match.index + match[0].length,
    });
  }

  const occurrences = new Map<string, number>();
  const blocks: LocatedInlineBlock[] = [];
  for (let index = 0; index < rows.length; index++) {
    const open = /^\s*(`{3,}|~{3,})\s*inkedmark\b/i.exec(rows[index].text);
    if (!open) continue;
    const marker = open[1];
    const close = new RegExp(`^\\s*${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    let closeIndex = index + 1;
    while (closeIndex < rows.length && !close.test(rows[closeIndex].text)) closeIndex++;
    if (closeIndex >= rows.length) break;
    const innerStart = rows[index].end;
    const innerEnd = closeIndex === index + 1 ? innerStart : rows[closeIndex - 1].contentEnd;
    const source = note.slice(innerStart, innerEnd);
    const parsed = parseInlineBlock(source);
    const occurrence = parsed.payload ? (occurrences.get(parsed.payload) ?? 0) : 0;
    if (parsed.payload) occurrences.set(parsed.payload, occurrence + 1);
    blocks.push({
      ...parsed,
      source,
      innerStart,
      innerEnd,
      lineStart: index,
      lineEnd: closeIndex,
      payloadOccurrence: occurrence,
    });
    index = closeIndex;
  }
  return blocks;
}

/** Re-locate one block after asynchronous work without relying on stale offsets. */
export function findInlineBlockByPayloadOccurrence(
  note: string,
  payload: string,
  occurrence: number,
): LocatedInlineBlock | null {
  return (
    scanInlineBlocks(note).find(
      (block) => block.payload === payload && block.payloadOccurrence === occurrence,
    ) ?? null
  );
}

/** Build a starter inline block from an encoded payload and optional caption. */
export function buildInlineBlock(payload: string, caption = ""): string {
  const captionLine = caption ? `caption: ${caption}\n` : "caption: \n";
  return "```inkedmark\n" + captionLine + payload + "\n```\n";
}

/**
 * Return `source` with its stroke payload replaced by `payload` and, when
 * `caption` is given, its `caption:` line replaced (or inserted at the top).
 * Every other line is kept verbatim. Without an existing payload line the
 * payload is appended.
 */
export function updateInlineBlockSource(
  source: string,
  payload: string,
  caption: string | null = null,
): string {
  const lines = source.split(/\r?\n/);
  // Drop a single trailing blank line so appended lines sit inside the block.
  if (lines.length > 1 && lines[lines.length - 1].trim() === "") lines.pop();
  const at = lines.findIndex((line) => /^v\d+:/.test(line.trim()));
  if (at >= 0) lines[at] = payload;
  else if (lines.length === 1 && lines[0].trim() === "") lines[0] = payload;
  else lines.push(payload);
  if (caption !== null) {
    const captionLine = `caption: ${caption}`.trimEnd() + (caption ? "" : " ");
    const c = lines.findIndex((line) => /^caption:/i.test(line.trim()));
    if (c >= 0) lines[c] = captionLine;
    else lines.unshift(captionLine);
  }
  return lines.join("\n");
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*inkedmark\b/;

/** Line range (0-based, inclusive) of a fenced ```inkedmark``` block, fences included. */
export interface BlockRange {
  lineStart: number;
  lineEnd: number;
}

/**
 * Locate a fenced ```inkedmark``` block whose inner text equals `source` in a
 * note. `hint` (from Obsidian's `getSectionInfo`) is checked first; when it no
 * longer matches (the note changed underneath the render), the whole note is
 * scanned and the block is returned only if it is unambiguous.
 */
export function findInlineBlock(
  note: string,
  source: string,
  hint?: BlockRange,
): BlockRange | null {
  const lines = note.split(/\r?\n/);
  const normalizedSource = normalizeNewlines(source);
  const matches = (r: BlockRange): boolean =>
    r.lineStart >= 0 &&
    r.lineEnd < lines.length &&
    r.lineEnd > r.lineStart &&
    FENCE_OPEN.test(lines[r.lineStart]) &&
    normalizeNewlines(lines.slice(r.lineStart + 1, r.lineEnd).join("\n")) === normalizedSource;

  if (hint && matches(hint)) return hint;

  const found: BlockRange[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t.startsWith(fence[0].repeat(fence.length)) && /^[`~]+\s*$/.test(t)) {
        const range = { lineStart: i, lineEnd: j };
        if (matches(range)) found.push(range);
        i = j;
        break;
      }
    }
  }
  return found.length === 1 ? found[0] : null;
}

/**
 * Locate the block for an asynchronous write without requiring its whole old
 * source to remain byte-for-byte identical. Exact source is the safe fast
 * path; payload fallbacks only accept a unique candidate or a candidate that
 * is disambiguated by the original caption/hint.
 */
export function findInlineBlockForWrite(
  note: string,
  source: string,
  hint?: BlockRange,
): InlineBlockWriteMatch | null {
  const scanned = scanInlineBlocks(note);
  const exact = findInlineBlock(note, source, hint);
  if (exact) {
    const block = scanned.find(
      (candidate) => candidate.lineStart === exact.lineStart && candidate.lineEnd === exact.lineEnd,
    );
    if (block) return { range: exact, block, strategy: "exact-source" };
  }

  const parsed = parseInlineBlock(source);
  if (!parsed.payload) return null;
  const candidates = scanned.filter((candidate) => candidate.payload === parsed.payload);
  if (candidates.length === 1) {
    const block = candidates[0];
    return { range: rangeForBlock(block), block, strategy: "payload" };
  }

  const captionMatches = candidates.filter((candidate) => candidate.caption === parsed.caption);
  if (captionMatches.length === 1) {
    const block = captionMatches[0];
    return { range: rangeForBlock(block), block, strategy: "payload-caption" };
  }

  if (hint) {
    const hintMatches = candidates.filter((candidate) => candidate.lineStart === hint.lineStart);
    if (hintMatches.length === 1) {
      const block = hintMatches[0];
      return { range: rangeForBlock(block), block, strategy: "payload-hint" };
    }
  }
  return null;
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function rangeForBlock(block: LocatedInlineBlock): BlockRange {
  return { lineStart: block.lineStart, lineEnd: block.lineEnd };
}


/**
 * Rewrite the inner text of the fenced block at `range` (fences kept as-is).
 */
export function replaceInlineBlock(note: string, range: BlockRange, inner: string): string {
  const newline = note.includes("\r\n") ? "\r\n" : "\n";
  const lines = note.split(/\r?\n/);
  const innerLines = normalizeNewlines(inner).split("\n");
  lines.splice(range.lineStart + 1, range.lineEnd - range.lineStart - 1, ...innerLines);
  return lines.join(newline);
}
