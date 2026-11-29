import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";

const args = process.argv.slice(2);
const valueAfter = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const fixturePath = valueAfter("--fixture");
const expected = Number(valueAfter("--expected-strokes") ?? "30");
const jsonOnly = args.includes("--json");

const bundled = await build({
  stdin: {
    contents: 'export * from "./src/input/stress-benchmark.ts";',
    resolveDir: process.cwd(),
    sourcefile: "input-gate-entry.ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  write: false,
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`;
const gate = await import(moduleUrl);

let report;
if (fixturePath) {
  if (!Number.isInteger(expected) || expected < 1) {
    throw new Error("--expected-strokes must be a positive integer.");
  }
  report = gate.evaluateCapturedInput(await readFile(resolve(fixturePath), "utf8"), expected);
} else {
  report = gate.runSyntheticBenchmark();
}

if (jsonOnly) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else if (fixturePath) {
  console.log(`Input gate: ${report.pass ? "PASS" : "FAIL"}`);
  console.log(
    `strokes ${report.replayedStrokeCount}/${report.expectedStrokeCount}; retention ${(report.strokeRetention * 100).toFixed(2)}%`,
  );
  console.log(
    `processing p95/max ${report.processingP95Ms.toFixed(2)}/${report.processingMaxMs.toFixed(2)}ms; dispatch p95/max ${report.dispatchDelayP95Ms.toFixed(2)}/${report.dispatchDelayMaxMs.toFixed(2)}ms`,
  );
  if (report.reasons.length) console.log(`failures: ${report.reasons.join("; ")}`);
} else {
  console.log(`Synthetic input gate: ${report.pass ? "PASS" : "FAIL"}`);
  console.log(
    `nominal ${report.nominal.replayedStrokeCount}/${report.nominal.expectedStrokeCount}, backlog ${report.nominal.maxBacklogMs.toFixed(2)}ms`,
  );
  console.log(
    `overload sentinel ${report.overloaded.replayedStrokeCount}/${report.overloaded.expectedStrokeCount}, dropped starts ${report.overloaded.droppedStrokeStarts}, backlog ${report.overloaded.maxBacklogMs.toFixed(2)}ms`,
  );
  console.log(
    `production replay ${report.productionReplay.samplesPerSecond.toFixed(0)} samples/s (${report.productionReplay.iterations} iterations)`,
  );
  console.log(
    `long-stroke wet-ink vector work reduction ${(report.longStrokeWetInk.workReduction * 100).toFixed(2)}% (${report.longStrokeWetInk.points} points)`,
  );
  console.log(
    `zoom sampling screen thresholds ${report.zoomSampling.screenThresholds.map((value) => value.toFixed(3)).join("/")}px`,
  );
  console.log(
    `lost-stroke reproduction: ${report.reproductionDetected ? "DETECTED" : "NOT DETECTED"}`,
  );
}

if (!report.pass) process.exitCode = 1;
