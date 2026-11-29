# inklayer

English | [简体中文](README_zh.md)

A general-purpose handwriting and PDF annotation plugin for Obsidian, focused on rendering performance for long strokes, dense strokes, and zooming, along with stylus pressure calibration and a PDF underlay architecture.

> **Upstream Attribution**: This project is a derivative work and architectural refactoring based on the open-source project **InkedMark** (MIT License). All original copyright notices and license terms are fully preserved. See the table below, [`LICENSE`](LICENSE), and [`NOTICE.md`](NOTICE.md) for inheritance and contribution boundaries.

## Demo

### Full Real-Time Handwriting Demo

![Full handwriting demo featuring English, Chinese, and mathematical formulas](docs/assets/demo-math-writing.gif)

### PDF Circling, Highlighting, and Erasing

![PDF circling, highlighting, and erasing demo](docs/assets/demo-pdf-annotation.gif)

### Note Zooming

![Note zooming demo](docs/assets/demo-note-zoom.gif)

## Upstream Inheritance & Scope of Changes

To keep engineering attribution clear, the table below summarizes the module boundaries between this version and the upstream baseline snapshot (`25515b65ce0e`):

| Module | Inherited from Upstream Baseline | Refactored / Added in `inklayer` |
| :--- | :--- | :--- |
| **Canvas Rendering** | Dual-layer Canvas (`dry` / `wet`) foundation, single-stroke incremental append, coordinate conversion | Three-layer ink Canvas (`dry` / `wetHead` / `wet`) for head caching, tail updates, and commit transitions; per-stroke outline computation reduced from $`O(n^{2})`$ to $`O(n)`$ |
| **Zoom & Selection** | Basic point and rectangle hit-testing, command-pattern `History` | RAF frame batching during zooming; fixed virtual paper coordinates with bounds caching; `Path2D` vector outline reuse with viewport-scoped Canvas redraws |
| **Input & Geometry** | `PointerController`, `coalesced` event sampling, `PalmRejection` framework, `perfect-freehand` wrapper | Guided pressure calibration (linear normalization using the 5th and 95th percentiles of sampled strokes); dedicated short-stroke rendering for mathematical formula strokes |
| **PDF Annotation** | — | `PDF.js`-based sidecar annotation overlay |
| **Performance Regression** | — | 3 deterministic operation-count regression gates and a queuing model |

## Architecture Overview

`wetHead`, `wet`, and `dry` are all Canvas elements; the standard pen branch refers to strokes eligible for incremental caching.
The responsibilities of the three ink canvases are:
- **`dry`**: Stores already committed strokes.
- **`wetHead`**: Caches the stabilized prefix of standard pen strokes; reused in the thin-pen path as a full-stroke synchronized preview and commit transition layer.
- **`wet`**: Updates the dynamic tail of the active stroke and also hosts selection preview overlays.

To balance visual quality and performance, standard pens preserve the prefix on `wetHead` while repeatedly replacing the tail on `wet`; thin pens hide `wet` and redraw the full stroke on `wetHead`.

```mermaid
flowchart TD
    A(["Stroke start"]) --> B["Record stroke points"]
    B --> C{"Stroke type"}

    C -->|"Standard pen"| D{"32 new stabilized points accumulated?"}
    D -->|Yes| E["wetHead: append new stroke segment<br/>preserve existing head pixels"]
    D -->|No| F["wet: clear previous tail region (to update stroke tip shape)<br/>wet: draw and display current tail"]
    E --> F

    C -->|"Thin pen (classified by reference pixel width)"| H["Hide wet (bypass tail layer)<br/>Clear previous preview pixels on wetHead<br/>wetHead: redraw and display full stroke for visual integrity"]

    F --> L{"Wait for next input<br/>Pointer up?"}
    H --> L
    L -->|No| B
    L -->|Yes| N(["Record final point<br/>Append completed stroke to dry<br/>Hide wet and wetHead after handoff<br/>Stroke end"])

```

## Core Engineering & Mathematical Design

### 1. Three-Layer Incremental Rendering & Sliding Window

([`src/canvas/renderer.ts`](src/canvas/renderer.ts))

Ink rendering is split across a dry ink layer (`dry`), a stabilized head layer (`wetHead`), and a dynamic tail layer (`wet`). Given $`n`$ accumulated points in the current stroke and $`c`$ points already baked onto `wetHead`, outlines are generated in segments using a **64-point tail + 32-point step + 10-point seam overlap**:

```math
t = \max(0, n - 64), \qquad b = \begin{cases} t, & t - c \ge 32 \\ c, & t - c < 32 \end{cases}
```

```math
\text{Baked segment} = [\max(0, c - 10),\, b], \qquad \text{Dynamic tail} = [\max(0, b - 10),\, n]
```

* **Complexity optimization**: In upstream InkedMark, appending new points required recomputing and redrawing all preceding points together. This project performs localized clearing and redrawing only on the stroke tail, reducing per-stroke outline input points from $`O(n^2)`$ to $`O(n)`$.
* To preserve visual quality, highlighters and ultra-thin pens bypass this incremental path.

### 2. Frame-Batched Zooming & Vector Path Reuse

([`src/canvas/zoom.ts`](src/canvas/zoom.ts), [`src/canvas/renderer.ts`](src/canvas/renderer.ts), [`src/view/ink-surface.ts`](src/view/ink-surface.ts))

Strokes are stored in fixed coordinates with cached `Path2D` vector outlines:

* **Frame batching & bounds caching**: High-frequency zoom events are merged and committed per screen refresh frame via RAF (event count $`E \to`$ frame count $`F`$); cached document height bounds are reused during zooming instead of scanning all document points on every event.
* **Eliminating vector outline recomputation**: Existing `Path2D` stroke outlines are reused during zooming; the renderer only recalculates and redraws the visible Canvas region based on the current viewport, without recomputing stroke geometry.

### 3. Guided Pressure Calibration & Short-Stroke Correction

([`src/ink/calibration.ts`](src/ink/calibration.ts), [`src/ink/pressure.ts`](src/ink/pressure.ts), [`src/ink/freehand.ts`](src/ink/freehand.ts))

* **Guided pressure calibration**: Effective pressure ranges vary considerably across styluses, and naive min/max normalization is easily skewed by ultra-light or overly heavy outliers. After collecting valid strokes on the test pad, the calibrator uses the $`P_{05}/P_{95}`$ percentiles to linearly map the working pressure interval to $`[0, 1]`$, allowing users to further fine-tune writing feel with four response curves and a $`\gamma`$ parameter.
* **Short-stroke correction**: Ultra-thin, short strokes such as mathematical subscripts/superscripts and decimal points often distort or degenerate under the fixed thresholds of the underlying freehand library. The renderer densifies strokes with too few points via interpolation along the longest segments, scales ultra-thin short strokes up during outline generation before scaling them back proportionally to improve fitting quality, and preserves stationary single-point taps instead of discarding them (better aligned with handwritten mathematics).

> For full formulas, the five-step calibration workflow, and known limitations, see [`docs/math-calibration.md`](docs/math-calibration.md).

### 4. `PDF.js` Sidecar Annotation Overlay

([`src/pdf/pdf-controller.ts`](src/pdf/pdf-controller.ts), [`src/model/pdf-document.ts`](src/model/pdf-document.ts), [`src/view/paged-background.ts`](src/view/paged-background.ts))

Strokes and source document metadata are persisted in a `<original-filename>.ink.md` sidecar file without modifying the original PDF. Multi-page PDFs (page width $`w_i`$, height $`h_i`$, page gap $`g = 24`$, maximum page width $`W = \max_i w_i`$) are mapped into unified paper coordinates:

```math
x_i = \frac{W - w_i}{2}, \qquad y_i = \sum_{j < i} (h_j + g)
```

## Deterministic Complexity & Regression Gates

> **Measurement scope**: All metrics in this section come from deterministic counting models under fixed workloads, used to verify reductions in algorithmic complexity and prevent regressions as the code evolves. **They are not equivalent to measured frame rates (FPS) or end-to-end touch latency on tablets/phones**. Core conclusions should be based on complexity.

### 1. Gate Verification Mechanisms

- **`input-gate`**: Directly calls the sliding-window partitioning function `planWetInkWindow` in memory, accumulates the number of long-stroke outline input points frame by frame, and runs a synthetic queuing model under both normal and overloaded scenarios to verify the ability to detect missed stroke starts when the main thread is blocked.
- **`selection-gate` and `zoom-gate`**: Perform formula calculations for predefined workloads + static checks; neither launches a browser to collect real-device frame rates. They are only theoretical demonstrations.

### 2. Complexity & Operation Count Comparison

| Metric | Fixed Workload | Complexity Change | Change Relative to the Old Model (Ratio / Reduction) |
| :--- | :--- | :--- | :--- |
| Long-stroke outline input points | $`n = 5000`$ points, $`+4`$ points per frame | **$`O(n^2) \to O(n)`$** | Approximately $`1/27.1`$, -96.31% |
| Zoom boundary point visits | $`D = 96{,}000`$ points (4000 strokes $`\times`$ 24 points), $`E = 240`$ zoom events | **$`O(E \cdot D) \to O(D)`$** | $`1/240`$, -99.58% |
| Selection move coordinate writes | $`S = 600`$ strokes $`\times`$ 40 points, $`E = 240`$ moves | **$`O(E \cdot SP) \to O(SP)`$** | $`1/240`$, -99.58% |
| Selection move path draws | Document with $`N = 4000`$ strokes, $`S = 600`$ selected strokes, $`F = 60`$ frames of display commits | **$`O(E \cdot N) \to O(N + F \cdot S)`$** | Approximately $`1/21.8`$, -95.42% |

### 3. Unoptimized Baseline Comparison

- **Long strokes**: During continuous input, all accumulated points of the current stroke are passed back into `perfect-freehand` each time to generate the complete outline.
- **Zooming**: Two-finger events are not batched into RAF frames and paper height is not cached; document points are scanned event by event to recompute bounds.
- **Old selection move model**: Corresponds to dragging without a wet-ink overlay preview: every move event rewrites the coordinates of the selected strokes and fully redraws the `dry` layer.

### 4. Applicability & Excluded Work:

- The long-stroke $`O(n^2) \to O(n)`$ improvement applies only to standard opaque pens; ultra-thin pens and highlighter strokes fall back to the original model to preserve visual quality.
- The $`F = 60`$ in the table is an input assumption of the frame-batching model, not a measured 60 FPS
- All operation counts exclude in-memory array allocations, Canvas pixel clearing, and mobile GPU compositing time.

### 5. Local Reproduction Commands

```bash
npm run test:input-gate -- --json
npm run test:selection-gate
npm run test:zoom-gate
```

## Privacy & Network Behavior

- **Local PDF Worker**: `pdf.worker.min.mjs` ships with the plugin and runs locally, without requesting a public CDN. PDF annotation does not require an online recognition API key.
- **Online handwriting recognition (LLM)**: Cloud recognition runs only after you configure an API key and explicitly trigger recognition; stroke images are then sent to the selected provider. User-configured local/self-hosted endpoints follow that endpoint's authentication requirements and may not require a key.
- **Experimental local recognition (TrOCR)**: First use requires an internet connection to download model weights and any required runtime resources. Recognition computation then runs locally; offline availability depends on those resources remaining cached.

## Installation & Local Build

### Manual Installation (4-File Release Bundle)

Because PDF parsing runs in a dedicated local Web Worker thread (avoiding public CDNs to guarantee offline availability and strict version parity with the main library), ensure all **4 files** below are placed in `<Your Vault>/.obsidian/plugins/inklayer/`:

1. `main.js`
2. `manifest.json`
3. `styles.css`
4. `pdf.worker.min.mjs`

You can download `inklayer-0.1.0.zip` directly from [Releases](https://github.com/Kangzhe-Peng/obsidian-inklayer/releases), extract it to the directory above, and enable `inklayer` in Obsidian settings.

### Build & Test from Source

```bash
git clone https://github.com/Kangzhe-Peng/obsidian-inklayer.git
cd obsidian-inklayer
npm ci
npm run build      # Builds main.js, copies pdf.worker.min.mjs from local pdfjs-dist, and verifies SHA-256
npm test           # Runs unit tests (1 online integration test skips automatically without a recognition API key)
npm run lint

```

## Known Limitations

* **Pressure calibration is not fully automated**: Clicking `Use sampled pressure range` only enables pressure sensitivity and populates the input interval `[inputMin, inputMax]`; curve shape, $`\gamma`$, and smoothing still require manual fine-tuning to personal preference.
* **Cache and memory boundaries**: The page-level vector batch cache currently has no hard LRU capacity limit, and initial construction or invalidation requires traversing the document; opening a PDF reads the full file bytes upfront, without streaming on-demand loading for very large PDFs.
* **Testing boundaries**: All unit tests rely on mocked canvases and deterministic models; mobile GPU compositing behavior, writing feel, and IME compatibility must be verified on real devices in a clean test vault.

## License & Acknowledgments

* This project continues the [MIT License](LICENSE) of upstream **InkedMark**, preserving the original copyright notice (`liqpil.com`).
* Copyright for the refactored and newly added code belongs to **Kangzhe Peng**. Architecture design and verification were led by the maintainer, with portions of frontend refactoring and test implementation assisted by AI coding tools. See [`NOTICE.md`](NOTICE.md) for full details.
