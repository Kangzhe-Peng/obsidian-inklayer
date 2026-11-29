export type MathDelimiterKind = "inline" | "display";

export interface MathDelimiterPair {
  kind: MathDelimiterKind;
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
}

export interface MathDelimiterScan {
  pairs: MathDelimiterPair[];
  unmatchedDisplay: number[];
  unmatchedInline: number[];
}

export interface DisplayMathRecoveryProposal {
  insertionAt: number;
  insertion: string;
  target: "next-inkedmark" | "end-of-note";
}

interface SourceLine {
  start: number;
  text: string;
}

interface FenceState {
  character: "`" | "~";
  length: number;
}

function sourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  const linePattern = /[^\r\n]*(?:\r\n|\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = linePattern.exec(source))) {
    if (!match[0] && match.index === source.length) break;
    const newlineLength = match[0].endsWith("\r\n") ? 2 : match[0].endsWith("\n") ? 1 : 0;
    lines.push({
      start: match.index,
      text: match[0].slice(0, match[0].length - newlineLength),
    });
  }
  return lines;
}

function isEscaped(source: string, position: number): boolean {
  let backslashes = 0;
  for (let index = position - 1; index >= 0 && source[index] === "\\"; index--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function isFenceOpening(line: string): FenceState | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return { character: match[1][0] as "`" | "~", length: match[1].length };
}

function isFenceClosing(line: string, fence: FenceState): boolean {
  const escapedCharacter = fence.character === "`" ? "`" : "~";
  const pattern = new RegExp(`^ {0,3}${escapedCharacter}{${fence.length},}\\s*$`);
  return pattern.test(line);
}

function isDisplayDelimiterLine(line: string): boolean {
  return line.trim() === "$$";
}

/** Scan Markdown math delimiters while ignoring fenced and inline code. */
export function scanMathDelimiters(source: string): MathDelimiterScan {
  const pairs: MathDelimiterPair[] = [];
  const unmatchedDisplay: number[] = [];
  const unmatchedInline: number[] = [];
  let fence: FenceState | null = null;
  let displayOpen: number | null = null;

  for (const line of sourceLines(source)) {
    if (fence) {
      if (isFenceClosing(line.text, fence)) fence = null;
      continue;
    }

    const openingFence = isFenceOpening(line.text);
    if (openingFence) {
      fence = openingFence;
      continue;
    }

    if (isDisplayDelimiterLine(line.text)) {
      const delimiterStart = line.start + line.text.indexOf("$$");
      if (displayOpen === null) displayOpen = delimiterStart;
      else {
        pairs.push({
          kind: "display",
          openStart: displayOpen,
          openEnd: displayOpen + 2,
          closeStart: delimiterStart,
          closeEnd: delimiterStart + 2,
        });
        displayOpen = null;
      }
      continue;
    }

    let inlineOpen: number | null = null;
    let inlineCodeLength = 0;
    for (let local = 0; local < line.text.length; local++) {
      const character = line.text[local];
      const position = line.start + local;

      if (character === "`" && !isEscaped(source, position)) {
        let runLength = 1;
        while (line.text[local + runLength] === "`") runLength++;
        if (inlineCodeLength === 0) inlineCodeLength = runLength;
        else if (inlineCodeLength === runLength) inlineCodeLength = 0;
        local += runLength - 1;
        continue;
      }
      if (inlineCodeLength > 0 || character !== "$") continue;
      if (isEscaped(source, position)) continue;

      // Display math is intentionally line-oriented here. A pair of dollars
      // in ordinary prose is not treated as two single-dollar boundaries.
      if (line.text[local + 1] === "$") {
        local++;
        continue;
      }

      if (inlineOpen === null) inlineOpen = position;
      else {
        pairs.push({
          kind: "inline",
          openStart: inlineOpen,
          openEnd: inlineOpen + 1,
          closeStart: position,
          closeEnd: position + 1,
        });
        inlineOpen = null;
      }
    }
    if (inlineOpen !== null) unmatchedInline.push(inlineOpen);
  }

  if (displayOpen !== null) unmatchedDisplay.push(displayOpen);
  return { pairs, unmatchedDisplay, unmatchedInline };
}

export function applyTextChange(source: string, from: number, to: number, insert: string): string {
  return source.slice(0, from) + insert + source.slice(to);
}

export function mergeRanges(
  ranges: Array<{ from: number; to: number }>,
): Array<{ from: number; to: number }> {
  const sorted = ranges
    .filter((range) => range.from < range.to)
    .sort((left, right) => left.from - right.from || left.to - right.to);
  const merged: Array<{ from: number; to: number }> = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || range.from > previous.to) merged.push({ ...range });
    else previous.to = Math.max(previous.to, range.to);
  }
  return merged;
}

export function isWhitespaceOnly(value: string): boolean {
  return value.trim() === "";
}

function lineStartAt(source: string, position: number): number {
  const newline = source.lastIndexOf("\n", Math.max(0, position - 1));
  return newline < 0 ? 0 : newline + 1;
}

function nextInkedmarkFence(source: string, position: number): number | null {
  return (
    sourceLines(source).find(
      (line) => line.start > position && /^ {0,3}`{3,}\s*inkedmark\b/i.test(line.text),
    )?.start ?? null
  );
}

export function proposeDisplayMathRepair(
  source: string,
  scan: MathDelimiterScan = scanMathDelimiters(source),
): DisplayMathRecoveryProposal | null {
  if (scan.unmatchedDisplay.length !== 1) return null;
  const opener = scan.unmatchedDisplay[0];
  const fenceStart = nextInkedmarkFence(source, opener);
  if (fenceStart !== null) {
    return {
      insertionAt: lineStartAt(source, fenceStart),
      insertion: "$$\n",
      target: "next-inkedmark",
    };
  }
  return {
    insertionAt: source.length,
    insertion: source.endsWith("\n") ? "$$\n" : "\n$$\n",
    target: "end-of-note",
  };
}
