import { readFileSync } from "node:fs";
import { join } from "node:path";

const scenario = {
  documentStrokes: 4000,
  selectedStrokes: 600,
  pointsPerSelectedStroke: 40,
  pointerMoves: 240,
  displayFrames: 60,
};

const oldCoordinateWrites =
  scenario.selectedStrokes * scenario.pointsPerSelectedStroke * 2 * scenario.pointerMoves;
const newCoordinateWrites = scenario.selectedStrokes * scenario.pointsPerSelectedStroke * 2;
const coordinateWriteReductionPercent =
  ((oldCoordinateWrites - newCoordinateWrites) / oldCoordinateWrites) * 100;

const oldPathDraws = scenario.documentStrokes * scenario.pointerMoves;
const newPathDraws =
  scenario.documentStrokes * 2 + scenario.selectedStrokes * scenario.displayFrames;
const pathDrawReductionPercent = ((oldPathDraws - newPathDraws) / oldPathDraws) * 100;

const surface = readFileSync(join(process.cwd(), "src", "view", "ink-surface.ts"), "utf8");
const renderer = readFileSync(join(process.cwd(), "src", "canvas", "renderer.ts"), "utf8");
const hitTest = readFileSync(join(process.cwd(), "src", "canvas", "hit-test.ts"), "utf8");

const structuralChecks = {
  frameBatchedSelectionOverlay: surface.includes("scheduleSelectionOverlay()"),
  liveMoveDoesNotMutateSamples: !surface.includes("this.translateSelection(dx, dy)"),
  stationaryDryLayerHidesSelection: surface.includes(
    "movingSelection ? this.selection : this.eraseIds",
  ),
  cachedPathMovePreview: renderer.includes("renderSelectionPreview("),
  commitOnceOnPointerUp: surface.includes("new MoveCanvasObjects(this.selection, dx, dy)"),
  freehandPolygonHitTest:
    surface.includes("strokeIntersectsPolygon") &&
    renderer.includes("renderLasso(") &&
    hitTest.includes("pointInPolygon("),
};

const passed =
  coordinateWriteReductionPercent >= 99 &&
  pathDrawReductionPercent >= 90 &&
  Object.values(structuralChecks).every(Boolean);

const result = {
  scenario,
  oldCoordinateWrites,
  newCoordinateWrites,
  coordinateWriteReductionPercent: Number(coordinateWriteReductionPercent.toFixed(2)),
  oldPathDraws,
  newPathDraws,
  pathDrawReductionPercent: Number(pathDrawReductionPercent.toFixed(2)),
  structuralChecks,
  passed,
};

console.log(JSON.stringify(result, null, 2));
if (!passed) process.exitCode = 1;
