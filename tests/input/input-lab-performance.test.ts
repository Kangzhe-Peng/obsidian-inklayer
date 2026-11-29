import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(process.cwd(), "src", "view", "ink-surface.ts"), "utf8");
const rendererSource = readFileSync(join(process.cwd(), "src", "canvas", "renderer.ts"), "utf8");
const viewSource = readFileSync(join(process.cwd(), "src", "view", "ink-view.ts"), "utf8");

function method(name: string, nextMarker: string): string {
  const start = source.indexOf(name);
  const end = source.indexOf(nextMarker, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("tablet input hot-path guards", () => {
  it("restores the pre-recording HUD state after Input Lab stops", () => {
    const body = method("stopInputRecording()", "get isInputRecording");
    expect(body).toContain("this.setDebug(this.debugBeforeRecording)");
  });

  it("does not rescan the whole document or force paper layout on every pen-up", () => {
    const body = method("private finishStroke", "// --- Eraser");
    expect(body).toContain("this.growPaperForStroke(stroke)");
    expect(body).not.toContain("ensurePaperSize");
    expect(body).not.toContain("documentBounds");
  });

  it("moves persistence/status notifications out of the synchronous pen-up path", () => {
    const finish = method("private finishStroke", "// --- Eraser");
    expect(finish).toContain("this.changed()");
    expect(finish).not.toContain("this.callbacks.onChange");
    const changed = method("private changed", "// --- Host-facing controls");
    expect(changed).toContain("this.callbacks.onMutate?.()");
    expect(changed).toContain("window.requestAnimationFrame");
    expect(changed.indexOf("window.requestAnimationFrame")).toBeLessThan(
      changed.indexOf("this.callbacks.onChange"),
    );
  });

  it("keeps live HUD statistics constant-time", () => {
    const body = method("private renderHud", "// --- Strokes");
    expect(body).not.toContain(".sort(");
    expect(body).not.toContain("hudPercentile");
  });

  it("renders short stroke heads immediately without displaying predicted points", () => {
    const input = method("private readonly pointerCallbacks", "// --- Diagnostic HUD");
    expect(input).toContain("shouldRenderWetImmediately");
    expect(input).toContain("this.activeStrokeReferenceScreenWidth = this.toolState.size");
    expect(input).toContain("this.renderWetNow()");
    const wet = method("private renderWetNow", "private finishStroke");
    expect(wet).toContain("this.activeStrokeReferenceScreenWidth");
    expect(wet).toContain("referenceScreenWidth");
    expect(wet).not.toContain("pendingPredicted");
    expect(wet).not.toContain("mapPressure");
  });

  it("cancels a pending wet handoff before any tool-specific pointer-down branch", () => {
    const input = method("private readonly pointerCallbacks", "// --- Diagnostic HUD");
    const begin = input.indexOf("this.renderer?.beginWetStroke()");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(begin).toBeLessThan(input.indexOf('this.toolState.tool === "eraser"'));
    expect(begin).toBeLessThan(input.indexOf('this.toolState.tool === "select"'));
    expect(input.match(/this\.renderer\?\.beginWetStroke\(\)/g)).toHaveLength(1);
  });

  it("paints committed ink before hiding wet ink on pen-up", () => {
    const finish = method("private finishStroke", "// --- Eraser");
    expect(finish).toContain(
      "this.renderer?.commitWetStroke(stroke, style.pressure.enabled, referenceScreenWidth)",
    );
    expect(finish).not.toContain("appendCommittedStroke");

    const start = rendererSource.indexOf("commitWetStroke(");
    const end = rendererSource.indexOf("\n  }", start);
    const commit = rendererSource.slice(start, end);
    expect(commit).not.toContain("this.clearWet");
    expect(commit.indexOf("this.appendCommittedStroke")).toBeLessThan(
      commit.indexOf("window.requestAnimationFrame"),
    );
    expect(commit).toContain("window.requestAnimationFrame");
    expect(commit).toContain('wetHead.classList.add("inkedmark-wet-hidden")');
    expect(commit).toContain('wet.classList.add("inkedmark-wet-hidden")');
    expect(commit).toContain("hideWet();");
  });

  it("debounces serialization and flushes pending ink on lifecycle boundaries", () => {
    expect(viewSource).toContain("this.scheduleSave()");
    expect(viewSource).toContain("this.plugin.settings.saveDebounceMs");
    expect(viewSource).toContain("this.serializedCache?.revision === this.saveRevision");
    expect(viewSource).toContain("this.flushScheduledSave()");
    expect(viewSource).toContain('activeDocument.visibilityState === "hidden"');
  });
});
