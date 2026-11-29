/** Stable identifiers, file conventions, and tuning constants. */

/** Plugin id — must match manifest.json. */
export const PLUGIN_ID = "inklayer";

/**
 * Build stamp injected by esbuild's `define` (see esbuild.config.mjs). Falls
 * back to "dev" when unbundled (e.g. under Vitest). Surfaced in the toolbar so
 * a tester can confirm which build is running.
 */
declare const __INKEDMARK_BUILD__: string;
export const BUILD_ID: string =
  typeof __INKEDMARK_BUILD__ !== "undefined" ? __INKEDMARK_BUILD__ : "dev";

/** Custom view type registered for `*.ink.md` files. */
export const VIEW_TYPE_INK = "inkedmark-view";

/** Filename suffix that marks a dedicated ink note. */
export const INK_FILE_SUFFIX = ".ink.md";

/** Frontmatter key whose truthy value claims a file for InkedMark. */
export const FRONTMATTER_FLAG = "inkedmark";

/** Frontmatter key holding the schema version. */
export const FRONTMATTER_VERSION = "inkedmark-version";

/** Label used in the `%%inkedmark … %%` data block and ```inkedmark``` fence. */
export const BLOCK_LABEL = "inkedmark";

/** Current stroke-document schema version. */
export const SCHEMA_VERSION = 2;

/** Default logical width of the paper roll, in CSS px. */
export const DEFAULT_PAPER_WIDTH = 1024;

/** Supported logical paper-width range. The width is document geometry. */
export const MIN_PAPER_WIDTH = 320;
export const MAX_PAPER_WIDTH = 4096;

/** Initial logical height of the paper roll, in CSS px. It grows with content. */
export const DEFAULT_PAPER_HEIGHT = 1400;

/** Extra vertical headroom kept below the lowest stroke, in CSS px. */
export const PAPER_GROWTH_MARGIN = 600;

/** Pen/highlighter sizes (stroke base width). */
export const SIZES = [2, 3, 5, 8, 12] as const;

/** Default ink palette (hex). Tuned to read on both light and dark themes. */
export const PALETTE = [
  "#1a1a1a",
  "#ffffff",
  "#e03131",
  "#1971c2",
  "#2f9e44",
  "#f08c00",
  "#9c36b5",
] as const;

/** Pressure fallback used for mouse input or when pressure is disabled. */
export const FALLBACK_PRESSURE = 0.5;

/**
 * Minimum screen-space distance between retained input samples, in CSS px.
 *
 * Keep this below half a pixel so small superscripts, subscripts, and lightly
 * drawn diagram curves retain their direction changes. Wet-ink rendering is
 * still capped to one outline build per animation frame, so retaining these
 * coalesced samples does not multiply the expensive geometry work.
 */
export const MIN_SAMPLE_DISTANCE = 0.35;

/** Highlighter default opacity. */
export const DEFAULT_HIGHLIGHTER_ALPHA = 0.14;

/** Eraser hit radius in screen px (converted to world via the viewport scale). */
/** Default eraser diameter in screen/CSS pixels. */
export const DEFAULT_ERASER_SIZE = 24;

/** Idle delay before auto-recognition fires after the last ink change. */
export const AUTO_RECOGNIZE_IDLE_MS = 30_000;

/** Provider id of the experimental on-device recognizer. */
export const TROCR_PROVIDER_ID = "trocr-local";

/** On-device recognizer models (English, line-level). fp32 only: the q8
 * exports of these models are rejected by the on-device ONNX stack (QDQ
 * transform error) even though they load in isolation - revisit if the
 * exports or onnxruntime-web are updated. */
export const TROCR_MODELS = {
  small: {
    id: "Xenova/trocr-small-handwritten",
    label: "Fast — small model (~250 MB)",
  },
  base: {
    id: "Xenova/trocr-base-handwritten",
    label: "Accurate — base model (~1.3 GB, desktop/WebGPU only)",
  },
} as const;

export type TrocrSize = keyof typeof TROCR_MODELS;
