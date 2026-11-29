import esbuild from "esbuild";
import process from "node:process";
import { builtinModules, createRequire } from "node:module";
import { copyFile, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectDirectory = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const production = process.argv[2] === "production";
const workerDestination = resolve(projectDirectory, "pdf.worker.min.mjs");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const buildId = production ? "release" : new Date().toISOString();

// This plugin only creates a local artifact. It never reads a deploy target,
// copies into a Vault, writes plugin settings, or connects to a device/CDN.
const pdfWorkerPlugin = {
  name: "inklayer-local-pdf-worker",
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length > 0) return;
      try {
        const workerSource = require.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs");
        if (!(await stat(workerSource)).isFile()) {
          return { errors: [{ text: "The installed PDF.js worker is not a regular file." }] };
        }
        const sourceBytes = await readFile(workerSource);
        await copyFile(workerSource, workerDestination);
        const outputBytes = await readFile(workerDestination);
        if (hash(sourceBytes) !== hash(outputBytes)) {
          return { errors: [{ text: "PDF.js worker copy failed its SHA-256 verification." }] };
        }
      } catch (error) {
        return {
          errors: [{ text: `Required local PDF.js worker could not be packaged: ${error instanceof Error ? error.message : String(error)}` }],
        };
      }
    });
  },
};

const context = await esbuild.context({
  absWorkingDir: projectDirectory,
  banner: {
    js: `/*
inklayer 0.1.0 — local bundled plugin output. Do not edit directly.
Copyright (c) 2026 Kangzhe Peng; upstream Copyright (c) 2026 liqpil.com.
Based on InkedMark @ 25515b65ce0ea9de47271f9b41c7c55cbc2605fa. See LICENSE and NOTICE.md.
*/`,
  },
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian", "electron",
    "@codemirror/autocomplete", "@codemirror/collab", "@codemirror/commands",
    "@codemirror/language", "@codemirror/lint", "@codemirror/search",
    "@codemirror/state", "@codemirror/view",
    "@lezer/common", "@lezer/highlight", "@lezer/lr",
    ...builtinModules,
    ...builtinModules.map((name) => `node:${name}`),
  ],
  format: "cjs",
  target: "es2020",
  loader: { ".md": "text" },
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  // Keep this internal symbol until the source consumers are deliberately renamed.
  define: { __INKEDMARK_BUILD__: JSON.stringify(buildId) },
  outfile: resolve(projectDirectory, "main.js"),
  minify: production,
  plugins: [pdfWorkerPlugin],
});

if (production) {
  try {
    await context.rebuild();
  } finally {
    await context.dispose();
  }
} else {
  await context.watch();
}
