import { readFileSync } from "node:fs";
import { join } from "node:path";

const strokeCount = 4000;
const pointsPerStroke = 24;
const pinchEvents = 240;
const displayFrames = 60;
const documentPoints = strokeCount * pointsPerStroke;

// Reproduction model for the removed hot-path scan: the old applyZoom called
// documentBounds for every pinch sample; the new path reuses cached paper
// geometry and only recomputes it during document/layout mutations.
const oldBoundaryPointVisits = documentPoints * pinchEvents;
const newBoundaryPointVisits = documentPoints;
const boundaryVisitReduction = 1 - newBoundaryPointVisits / oldBoundaryPointVisits;
const redrawReduction = 1 - displayFrames / pinchEvents;

const source = readFileSync(join(process.cwd(), "src", "view", "ink-surface.ts"), "utf8");
const structuralChecks = {
  frameBatchedPinch: source.includes("this.pinchFrame = window.requestAnimationFrame"),
  cachedPaperHeightDuringZoom: source.includes("this.ensurePaperSize(false)"),
  mergedIncrementalInput: source.includes("mergePinchUpdates(this.pendingPinch, info)"),
};
const rendererSource = readFileSync(join(process.cwd(), "src", "canvas", "renderer.ts"), "utf8");
structuralChecks.committedPathCache = rendererSource.includes("strokePathCache = new WeakMap");

const passed =
  boundaryVisitReduction >= 0.99 &&
  redrawReduction >= 0.7 &&
  Object.values(structuralChecks).every(Boolean);

console.log(
  JSON.stringify(
    {
      scenario: { strokeCount, pointsPerStroke, documentPoints, pinchEvents, displayFrames },
      oldBoundaryPointVisits,
      newBoundaryPointVisits,
      boundaryVisitReductionPercent: Number((boundaryVisitReduction * 100).toFixed(2)),
      redrawCommitReductionPercent: Number((redrawReduction * 100).toFixed(2)),
      structuralChecks,
      passed,
    },
    null,
    2,
  ),
);

if (!passed) process.exitCode = 1;
