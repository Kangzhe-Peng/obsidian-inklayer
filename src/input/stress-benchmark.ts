/** Deterministic rapid-stylus generation, backlog simulation, and release gates. */

import { defaultPenPresets } from "../ink/presets";
import { planWetInkWindow } from "../canvas/renderer";
import { worldSampleDistance } from "../ink/stroke-builder";
import {
  type DiagnosticSample,
  type InputFixture,
  type InputRecordType,
  type RawInputRecord,
  parseInputFixture,
  replayInputFixture,
  summarizeInput,
} from "./diagnostics";

export interface RapidStylusScenario {
  strokeCount: number;
  pointsPerStroke: number;
  sampleIntervalMs: number;
  interStrokeGapMs: number;
  coalescedBatchSize: number;
  strokeLength: number;
}

export interface PipelineCostProfile {
  downMs: number;
  moveBaseMs: number;
  movePerSampleMs: number;
  upMs: number;
  /** A delayed landing beyond this deadline models a WebView/OS-lost stroke. */
  maxStartDelayMs: number;
}

export interface PipelineSimulation {
  fixture: InputFixture;
  droppedStrokeStarts: number;
  processingBusyMs: number;
  maxBacklogMs: number;
}

export interface InputGateThresholds {
  expectedStrokeCount: number;
  minStrokeRetention: number;
  minCommittedSamplesPerStroke: number;
  maxCancelCount: number;
  maxProcessingP95Ms: number;
  maxProcessingMaxMs: number;
  maxDispatchP95Ms: number;
  maxDispatchMaxMs: number;
  maxMoveGapMs: number;
}

export interface InputGateReport {
  pass: boolean;
  reasons: string[];
  expectedStrokeCount: number;
  observedDownCount: number;
  observedUpCount: number;
  replayedStrokeCount: number;
  strokeRetention: number;
  committedSamplesPerStroke: number;
  cancelCount: number;
  processingP95Ms: number;
  processingMaxMs: number;
  dispatchDelayP95Ms: number;
  dispatchDelayMaxMs: number;
  maxMoveGapMs: number;
}

export interface SyntheticBenchmarkReport {
  scenario: RapidStylusScenario;
  nominal: InputGateReport & { droppedStrokeStarts: number; maxBacklogMs: number };
  overloaded: InputGateReport & { droppedStrokeStarts: number; maxBacklogMs: number };
  reproductionDetected: boolean;
  productionReplay: {
    iterations: number;
    durationMs: number;
    samplesPerSecond: number;
  };
  longStrokeWetInk: {
    points: number;
    fullVectorPointWork: number;
    incrementalVectorPointWork: number;
    workReduction: number;
    pass: boolean;
  };
  zoomSampling: {
    screenThresholds: number[];
    pass: boolean;
  };
  pass: boolean;
}

export const DEFAULT_RAPID_SCENARIO: RapidStylusScenario = {
  strokeCount: 60,
  pointsPerStroke: 14,
  sampleIntervalMs: 1.5,
  interStrokeGapMs: 1,
  coalescedBatchSize: 2,
  strokeLength: 42,
};

export const DEFAULT_INPUT_GATE: Omit<InputGateThresholds, "expectedStrokeCount"> = {
  minStrokeRetention: 1,
  minCommittedSamplesPerStroke: 3,
  maxCancelCount: 0,
  maxProcessingP95Ms: 4,
  maxProcessingMaxMs: 8,
  maxDispatchP95Ms: 16,
  maxDispatchMaxMs: 32,
  maxMoveGapMs: 32,
};

export const NOMINAL_PIPELINE_COST: PipelineCostProfile = {
  downMs: 0.2,
  moveBaseMs: 0.15,
  movePerSampleMs: 0.08,
  upMs: 0.8,
  maxStartDelayMs: 16,
};

export const OVERLOADED_PIPELINE_COST: PipelineCostProfile = {
  downMs: 1.5,
  moveBaseMs: 2.5,
  movePerSampleMs: 1.4,
  upMs: 14,
  maxStartDelayMs: 12,
};

function sample(
  pointerId: number,
  x: number,
  y: number,
  timeStamp: number,
  pressure: number,
  buttons: number,
): DiagnosticSample {
  return {
    x,
    y,
    pressure,
    tiltX: -24 + (pointerId % 5),
    tiltY: 18,
    timeStamp,
    pointerType: "pen",
    pointerId,
    buttons,
    twist: 0,
  };
}

function record(
  type: InputRecordType,
  value: DiagnosticSample,
  coalescedSamples: DiagnosticSample[] = [],
): RawInputRecord {
  return {
    type,
    pointerType: "pen",
    pointerId: value.pointerId,
    pressure: value.pressure,
    coalesced: coalescedSamples.length,
    timeStamp: value.timeStamp,
    sample: value,
    coalescedSamples,
    predictedSamples: [],
    coalescedApiAvailable: true,
    predictedApiAvailable: false,
  };
}

/** Generate short, separated strokes faster than a typical 120 Hz stylus stream. */
export function generateRapidStylusFixture(
  scenario: Partial<RapidStylusScenario> = {},
): InputFixture {
  const config = { ...DEFAULT_RAPID_SCENARIO, ...scenario };
  if (config.strokeCount < 1 || config.pointsPerStroke < 3) {
    throw new Error("Rapid stylus scenarios need at least one stroke and three points per stroke.");
  }
  const records: RawInputRecord[] = [];
  let timeStamp = 0;
  for (let strokeIndex = 0; strokeIndex < config.strokeCount; strokeIndex++) {
    const pointerId = 1000 + strokeIndex;
    const baseX = 20 + (strokeIndex % 12) * 58;
    const baseY = 20 + Math.floor(strokeIndex / 12) * 58;
    const samples = Array.from({ length: config.pointsPerStroke }, (_, pointIndex) => {
      const t = pointIndex / (config.pointsPerStroke - 1);
      const pressure = 0.22 + 0.62 * Math.sin(Math.PI * t);
      return sample(
        pointerId,
        baseX + config.strokeLength * t,
        baseY + Math.sin(t * Math.PI * 1.5) * 8,
        timeStamp + pointIndex * config.sampleIntervalMs,
        pressure,
        pointIndex === config.pointsPerStroke - 1 ? 0 : 1,
      );
    });
    records.push(record("down", samples[0]));
    const interior = samples.slice(1, -1);
    for (let index = 0; index < interior.length; index += config.coalescedBatchSize) {
      const batch = interior.slice(index, index + config.coalescedBatchSize);
      records.push(record("move", batch[batch.length - 1], batch));
    }
    records.push(record("up", samples[samples.length - 1]));
    timeStamp =
      samples[samples.length - 1].timeStamp + config.interStrokeGapMs + config.sampleIntervalMs;
  }
  return {
    schemaVersion: 1,
    metadata: {
      name: "rapid-separated-strokes",
      capturedAt: "2000-01-01T00:00:00.000Z",
      device: "deterministic synthetic 120+ Hz stylus",
      app: "inklayer input gate",
      presetId: defaultPenPresets()[0].id,
      synthetic: true,
      notes: `${config.strokeCount} separated strokes; ${config.pointsPerStroke} samples each`,
    },
    records,
  };
}

function processingCost(recordValue: RawInputRecord, profile: PipelineCostProfile): number {
  if (recordValue.type === "down") return profile.downMs;
  if (recordValue.type === "up" || recordValue.type === "cancel") return profile.upMs;
  const committed = Math.max(1, recordValue.coalescedSamples.length);
  return profile.moveBaseMs + committed * profile.movePerSampleMs;
}

/**
 * Model the single JavaScript thread. When backlog delays a new landing beyond
 * the configured device deadline, the entire stroke is omitted, reproducing
 * the observable fast-writing symptom without pretending to model vendor
 * firmware internals.
 */
export function simulateInputPipeline(
  fixture: InputFixture,
  profile: PipelineCostProfile,
): PipelineSimulation {
  const records: RawInputRecord[] = [];
  const droppedPointers = new Set<number>();
  let busyUntil = fixture.records[0]?.timeStamp ?? 0;
  let droppedStrokeStarts = 0;
  let processingBusyMs = 0;
  let maxBacklogMs = 0;

  for (const source of fixture.records) {
    if (droppedPointers.has(source.pointerId)) {
      if (source.type === "up" || source.type === "cancel") {
        droppedPointers.delete(source.pointerId);
      }
      continue;
    }
    const handlerStart = Math.max(source.timeStamp, busyUntil);
    const dispatchDelay = handlerStart - source.timeStamp;
    maxBacklogMs = Math.max(maxBacklogMs, dispatchDelay);
    if (source.type === "down" && dispatchDelay > profile.maxStartDelayMs) {
      droppedStrokeStarts += 1;
      droppedPointers.add(source.pointerId);
      continue;
    }
    const cost = processingCost(source, profile);
    processingBusyMs += cost;
    busyUntil = handlerStart + cost;
    records.push({
      ...source,
      sample: { ...source.sample },
      coalescedSamples: source.coalescedSamples.map((item) => ({ ...item })),
      predictedSamples: source.predictedSamples.map((item) => ({ ...item })),
      handlerStartTimeStamp: handlerStart,
      processingDurationMs: cost,
    });
  }

  return {
    fixture: {
      ...fixture,
      metadata: {
        ...fixture.metadata,
        notes: `${fixture.metadata.notes ?? ""}; simulated pipeline`,
      },
      records,
    },
    droppedStrokeStarts,
    processingBusyMs,
    maxBacklogMs,
  };
}

export function evaluateInputGate(
  fixture: InputFixture,
  thresholds: InputGateThresholds,
): InputGateReport {
  const stats = summarizeInput(fixture);
  const replayedStrokeCount = replayInputFixture(fixture, defaultPenPresets()[0].style).length;
  const observedUpCount = fixture.records.filter((item) => item.type === "up").length;
  const strokeRetention = replayedStrokeCount / thresholds.expectedStrokeCount;
  const committedSamplesPerStroke =
    replayedStrokeCount > 0 ? stats.committedSampleCount / replayedStrokeCount : 0;
  const reasons: string[] = [];
  const require = (condition: boolean, message: string): void => {
    if (!condition) reasons.push(message);
  };

  require(stats.strokeCount ===
    thresholds.expectedStrokeCount, `pointerdown ${stats.strokeCount}/${thresholds.expectedStrokeCount}`);
  require(observedUpCount ===
    stats.strokeCount, `pointerup ${observedUpCount}/${stats.strokeCount}`);
  require(strokeRetention >=
    thresholds.minStrokeRetention, `stroke retention ${(strokeRetention * 100).toFixed(2)}%`);
  require(committedSamplesPerStroke >=
    thresholds.minCommittedSamplesPerStroke, `committed samples/stroke ${committedSamplesPerStroke.toFixed(2)}`);
  require(stats.cancelCount <= thresholds.maxCancelCount, `cancel count ${stats.cancelCount}`);
  require(stats.processingP95Ms <=
    thresholds.maxProcessingP95Ms, `processing p95 ${stats.processingP95Ms.toFixed(2)}ms`);
  require(stats.processingMaxMs <=
    thresholds.maxProcessingMaxMs, `processing max ${stats.processingMaxMs.toFixed(2)}ms`);
  require(stats.dispatchDelayP95Ms <=
    thresholds.maxDispatchP95Ms, `dispatch delay p95 ${stats.dispatchDelayP95Ms.toFixed(2)}ms`);
  require(stats.dispatchDelayMaxMs <=
    thresholds.maxDispatchMaxMs, `dispatch delay max ${stats.dispatchDelayMaxMs.toFixed(2)}ms`);
  require(stats.maxMoveGapMs <= thresholds.maxMoveGapMs, `move gap max ${stats.maxMoveGapMs}ms`);

  return {
    pass: reasons.length === 0,
    reasons,
    expectedStrokeCount: thresholds.expectedStrokeCount,
    observedDownCount: stats.strokeCount,
    observedUpCount,
    replayedStrokeCount,
    strokeRetention,
    committedSamplesPerStroke,
    cancelCount: stats.cancelCount,
    processingP95Ms: stats.processingP95Ms,
    processingMaxMs: stats.processingMaxMs,
    dispatchDelayP95Ms: stats.dispatchDelayP95Ms,
    dispatchDelayMaxMs: stats.dispatchDelayMaxMs,
    maxMoveGapMs: stats.maxMoveGapMs,
  };
}

export function evaluateCapturedInput(text: string, expectedStrokeCount: number): InputGateReport {
  return evaluateInputGate(parseInputFixture(text), {
    ...DEFAULT_INPUT_GATE,
    expectedStrokeCount,
  });
}

export function estimateLongStrokeWetInkWork(
  points = 5000,
  frameStep = 4,
): {
  points: number;
  fullVectorPointWork: number;
  incrementalVectorPointWork: number;
  workReduction: number;
  pass: boolean;
} {
  let cached = 0;
  let fullVectorPointWork = 0;
  let incrementalVectorPointWork = 0;
  for (let count = frameStep; count <= points; count += frameStep) {
    const plan = planWetInkWindow(count, cached);
    fullVectorPointWork += count;
    incrementalVectorPointWork += count - plan.tailFrom;
    if (plan.bakeTo > cached) {
      incrementalVectorPointWork += plan.bakeTo - plan.bakeFrom;
      cached = plan.bakeTo;
    }
  }
  const workReduction = 1 - incrementalVectorPointWork / fullVectorPointWork;
  return {
    points,
    fullVectorPointWork,
    incrementalVectorPointWork,
    workReduction,
    pass: workReduction >= 0.9,
  };
}

export function runSyntheticBenchmark(
  scenario: Partial<RapidStylusScenario> = {},
): SyntheticBenchmarkReport {
  const fixture = generateRapidStylusFixture(scenario);
  const expectedStrokeCount = fixture.records.filter((item) => item.type === "down").length;
  const thresholds = { ...DEFAULT_INPUT_GATE, expectedStrokeCount };
  const nominalSimulation = simulateInputPipeline(fixture, NOMINAL_PIPELINE_COST);
  const overloadedSimulation = simulateInputPipeline(fixture, OVERLOADED_PIPELINE_COST);
  const nominal = {
    ...evaluateInputGate(nominalSimulation.fixture, thresholds),
    droppedStrokeStarts: nominalSimulation.droppedStrokeStarts,
    maxBacklogMs: nominalSimulation.maxBacklogMs,
  };
  const overloaded = {
    ...evaluateInputGate(overloadedSimulation.fixture, thresholds),
    droppedStrokeStarts: overloadedSimulation.droppedStrokeStarts,
    maxBacklogMs: overloadedSimulation.maxBacklogMs,
  };

  const iterations = 100;
  const started = performance.now();
  let replayedSamples = 0;
  for (let index = 0; index < iterations; index++) {
    replayedSamples += replayInputFixture(fixture, defaultPenPresets()[0].style).reduce(
      (sum, points) => sum + points.length / 3,
      0,
    );
  }
  const durationMs = Math.max(0.001, performance.now() - started);
  const reproductionDetected =
    !overloaded.pass && overloaded.droppedStrokeStarts > 0 && overloaded.strokeRetention < 1;
  const longStrokeWetInk = estimateLongStrokeWetInkWork();
  const screenThresholds = [0.5, 1, 2, 4].map((scale) => worldSampleDistance(0.35, scale) * scale);
  const zoomSamplingPass = screenThresholds.every(
    (threshold) => Math.abs(threshold - screenThresholds[0]) < 1e-9,
  );
  return {
    scenario: { ...DEFAULT_RAPID_SCENARIO, ...scenario },
    nominal,
    overloaded,
    reproductionDetected,
    productionReplay: {
      iterations,
      durationMs,
      samplesPerSecond: replayedSamples / (durationMs / 1000),
    },
    longStrokeWetInk,
    zoomSampling: { screenThresholds, pass: zoomSamplingPass },
    pass: nominal.pass && reproductionDetected && longStrokeWetInk.pass && zoomSamplingPass,
  };
}
