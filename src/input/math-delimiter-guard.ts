import { type Extension, Prec } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import {
  applyTextChange,
  isWhitespaceOnly,
  mergeRanges,
  scanMathDelimiters,
  type MathDelimiterPair,
} from "./math-delimiter-model";

const DISPLAY_TEMPLATE = "$$\n\n$$";

export type DeleteDirection = "backward" | "forward";

export interface DeletionSelection {
  from: number;
  to: number;
}

export type MathInputAction =
  | { type: "replace"; from: number; to: number; insert: string; selectionAnchor: number }
  | { type: "block" };

function delimiterIntersects(
  from: number,
  to: number,
  delimiterFrom: number,
  delimiterTo: number,
): boolean {
  return from < delimiterTo && to > delimiterFrom;
}

function deletionRange(
  sourceLength: number,
  selection: DeletionSelection,
  direction: DeleteDirection,
): { from: number; to: number } | null {
  if (selection.from !== selection.to) return { from: selection.from, to: selection.to };
  if (direction === "backward") {
    if (selection.from === 0) return null;
    return { from: selection.from - 1, to: selection.from };
  }
  if (selection.to >= sourceLength) return null;
  return { from: selection.to, to: selection.to + 1 };
}

function pairDelimiterRanges(pair: MathDelimiterPair): Array<{ from: number; to: number }> {
  return [
    { from: pair.openStart, to: pair.openEnd },
    { from: pair.closeStart, to: pair.closeEnd },
  ];
}

function selectionCoversPair(
  deletion: { from: number; to: number },
  pair: MathDelimiterPair,
): boolean {
  return (
    deletion.from <= pair.openStart && deletion.to >= pair.closeEnd && deletion.from !== deletion.to
  );
}

function isEmptyInlineContent(value: string): boolean {
  return isWhitespaceOnly(value) || value === "\\";
}

function contentAfterDeletion(
  source: string,
  deletion: { from: number; to: number },
  pair: MathDelimiterPair,
): string | null {
  if (deletion.from < pair.openEnd || deletion.to > pair.closeStart) return null;
  const content = source.slice(pair.openEnd, pair.closeStart);
  const relativeFrom = deletion.from - pair.openEnd;
  const relativeTo = deletion.to - pair.openEnd;
  return applyTextChange(content, relativeFrom, relativeTo, "");
}

export function safeDeletionChanges(
  source: string,
  selection: DeletionSelection,
  direction: DeleteDirection,
): Array<{ from: number; to: number }> | null {
  const deletion = deletionRange(source.length, selection, direction);
  if (!deletion) return null;

  const scan = scanMathDelimiters(source);
  const touchedPairs = scan.pairs.filter(
    (pair) =>
      delimiterIntersects(deletion.from, deletion.to, pair.openStart, pair.openEnd) ||
      delimiterIntersects(deletion.from, deletion.to, pair.closeStart, pair.closeEnd),
  );

  const ranges: Array<{ from: number; to: number }> = [];
  for (const pair of touchedPairs) {
    // Selecting an entire formula is already safe: normal deletion removes
    // both boundaries and its body, so preserve that user intent.
    if (selectionCoversPair(deletion, pair)) continue;
    ranges.push(...pairDelimiterRanges(pair));
  }

  // If deleting the last placeholder/content character would leave an empty
  // inline formula, remove the whole inline expression atomically.
  if (touchedPairs.length === 0) {
    for (const pair of scan.pairs) {
      if (pair.kind !== "inline") continue;
      const remaining = contentAfterDeletion(source, deletion, pair);
      if (remaining !== null && isEmptyInlineContent(remaining)) {
        ranges.push({ from: pair.openStart, to: pair.closeEnd });
        break;
      }
    }
  }

  if (ranges.length === 0) return null;
  ranges.push(deletion);
  return mergeRanges(ranges);
}

function interceptDeletion(view: EditorView, direction: DeleteDirection): boolean {
  const changes = safeDeletionChanges(
    view.state.doc.toString(),
    view.state.selection.main,
    direction,
  );
  if (!changes) return false;
  view.dispatch({ changes: changes.map((change) => ({ ...change, insert: "" })) });
  return true;
}

function containsNewUnmatchedDisplay(
  before: ReturnType<typeof scanMathDelimiters>,
  after: ReturnType<typeof scanMathDelimiters>,
  from: number,
  to: number,
): number | null {
  const oldOpeners = new Set(before.unmatchedDisplay);
  return (
    after.unmatchedDisplay.find((position) => {
      if (oldOpeners.has(position)) return false;
      const tokenFrom = position;
      const tokenTo = position + 2;
      return tokenFrom <= to && tokenTo >= from;
    }) ?? null
  );
}

export function mathInputAction(
  source: string,
  from: number,
  to: number,
  text: string,
): MathInputAction | null {
  if (!text.includes("$")) return null;

  const candidate = applyTextChange(source, from, to, text);
  const before = scanMathDelimiters(source);
  const after = scanMathDelimiters(candidate);
  const newUnmatchedDisplay = containsNewUnmatchedDisplay(before, after, from, to);
  if (newUnmatchedDisplay === null) return null;

  // A single typed dollar completing a line-only double-dollar token, or a
  // direct double-dollar input, becomes a complete block atomically. Existing
  // paired dm snippets do not enter this branch.
  if (text === "$" || text === "$$") {
    const delimiterFrom = text === "$" && from > 0 && source[from - 1] === "$" ? from - 1 : from;
    return {
      type: "replace",
      from: delimiterFrom,
      to,
      insert: DISPLAY_TEMPLATE,
      selectionAnchor: delimiterFrom + 3,
    };
  }

  // Never paste an unpaired display opener into the document. Reject it rather
  // than repairing after Obsidian's Markdown parser runs.
  return { type: "block" };
}

function handleInput(view: EditorView, from: number, to: number, text: string): boolean {
  const action = mathInputAction(view.state.doc.toString(), from, to, text);
  if (action === null) return false;
  if (action.type === "block") return true;
  view.dispatch({
    changes: { from: action.from, to: action.to, insert: action.insert },
    selection: { anchor: action.selectionAnchor },
  });
  return true;
}

function beforeInputHandler(event: InputEvent, view: EditorView): boolean {
  if (event.inputType === "deleteContentBackward") {
    const changes = safeDeletionChanges(
      view.state.doc.toString(),
      view.state.selection.main,
      "backward",
    );
    if (!changes) return false;
    event.preventDefault();
    view.dispatch({ changes: changes.map((change) => ({ ...change, insert: "" })) });
    return true;
  }
  if (event.inputType === "deleteContentForward") {
    const changes = safeDeletionChanges(
      view.state.doc.toString(),
      view.state.selection.main,
      "forward",
    );
    if (!changes) return false;
    event.preventDefault();
    view.dispatch({ changes: changes.map((change) => ({ ...change, insert: "" })) });
    return true;
  }
  return false;
}

const deletionKeymap: KeyBinding[] = [
  { key: "Backspace", run: (view) => interceptDeletion(view, "backward") },
  { key: "Delete", run: (view) => interceptDeletion(view, "forward") },
];

export function installMathDelimiterGuard(): Extension {
  return [
    Prec.highest(EditorView.inputHandler.of(handleInput)),
    Prec.highest(EditorView.domEventHandlers({ beforeinput: beforeInputHandler })),
    Prec.highest(keymap.of(deletionKeymap)),
  ];
}
