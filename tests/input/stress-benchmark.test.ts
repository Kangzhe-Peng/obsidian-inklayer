import { describe, expect, it } from "vitest";
import {
  DEFAULT_INPUT_GATE,
  NOMINAL_PIPELINE_COST,
  OVERLOADED_PIPELINE_COST,
  evaluateInputGate,
  generateRapidStylusFixture,
  runSyntheticBenchmark,
  simulateInputPipeline,
} from "../../src/input/stress-benchmark";

describe("rapid stylus release gate", () => {
  it("preserves every stroke through the production replay path at nominal cost", () => {
    const fixture = generateRapidStylusFixture({ strokeCount: 30 });
    const simulated = simulateInputPipeline(fixture, NOMINAL_PIPELINE_COST);
    const report = evaluateInputGate(simulated.fixture, {
      ...DEFAULT_INPUT_GATE,
      expectedStrokeCount: 30,
    });
    expect(simulated.droppedStrokeStarts).toBe(0);
    expect(report.pass, report.reasons.join("; ")).toBe(true);
    expect(report.replayedStrokeCount).toBe(30);
    expect(report.strokeRetention).toBe(1);
  });

  it("reproduces lost starts when previous-stroke work overruns the next landing", () => {
    const fixture = generateRapidStylusFixture({ strokeCount: 30 });
    const simulated = simulateInputPipeline(fixture, OVERLOADED_PIPELINE_COST);
    const report = evaluateInputGate(simulated.fixture, {
      ...DEFAULT_INPUT_GATE,
      expectedStrokeCount: 30,
    });
    expect(simulated.droppedStrokeStarts).toBeGreaterThan(0);
    expect(report.pass).toBe(false);
    expect(report.replayedStrokeCount).toBeLessThan(30);
    expect(report.reasons.some((reason) => reason.startsWith("pointerdown"))).toBe(true);
  });

  it("requires both a clean nominal run and a detected overload sentinel", () => {
    const report = runSyntheticBenchmark({ strokeCount: 30 });
    expect(report.nominal.pass).toBe(true);
    expect(report.overloaded.pass).toBe(false);
    expect(report.reproductionDetected).toBe(true);
    expect(report.longStrokeWetInk.pass).toBe(true);
    expect(report.longStrokeWetInk.workReduction).toBeGreaterThanOrEqual(0.9);
    expect(report.zoomSampling.pass).toBe(true);
    expect(report.pass).toBe(true);
  });

  it("does not count intentional pen-up time as an in-stroke move gap", () => {
    const fixture = generateRapidStylusFixture({
      strokeCount: 3,
      interStrokeGapMs: 500,
    });
    const report = evaluateInputGate(
      simulateInputPipeline(fixture, NOMINAL_PIPELINE_COST).fixture,
      { ...DEFAULT_INPUT_GATE, expectedStrokeCount: 3 },
    );
    expect(report.maxMoveGapMs).toBeLessThanOrEqual(3);
    expect(report.pass, report.reasons.join("; ")).toBe(true);
  });
});
