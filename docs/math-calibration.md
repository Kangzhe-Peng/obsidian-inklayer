# Pressure Calibration & Short-Stroke Geometry

[← Back to README](../README.md)

This document details the mathematical formulation, calibration workflow, and known boundaries behind stylus pressure normalization and short-stroke rendering in `inklayer`.

## 1. Pipeline Separation

Pressure calibration and short-stroke geometry operate as two decoupled layers:

1. **Pressure Calibration & Mapping** ([`src/ink/calibration.ts`](../src/ink/calibration.ts), [`src/ink/pressure.ts`](../src/ink/pressure.ts), [`src/ink/stroke-builder.ts`](../src/ink/stroke-builder.ts)): Estimates a stylus-specific working pressure interval $`[a, b]`$ from sampled strokes and maps raw pressure $`p`$ into a normalized output pressure $`p'`$.
2. **Short-Stroke Geometry (`geometryVersion = 2`)** ([`src/ink/freehand.ts`](../src/ink/freehand.ts)): Takes the already mapped point sequence $`[x, y, p']`$ and generates stroke outlines resilient to ultra-short strokes, stationary dots, and thin-pen distortion. The geometry layer does not recalibrate raw pressure.

---

## 2. Guided $`P_{05}/P_{95}`$ Pressure Calibration

### 2.1 Sampling Criteria

- Only stylus events (`pointerType === "pen"`) are collected for statistical calibration; mouse input is rendered on the test pad for visual preview only.
- Valid samples must be finite and satisfy $`0 < p \le 1`$. Coalesced pointer events are expanded during collection, while zero-pressure lift-off events are excluded.
- At least **20 valid pressure sample points** (not 20 strokes) are required before recommending an input interval.

### 2.2 Quantile Estimator & Recommended Input Interval

Given $`n`$ sorted valid pressure samples $`p_{(0)} \le p_{(1)} \le \dots \le p_{(n-1)}`$, the $`q`$-quantile is computed via linear interpolation:

```math
h = (n - 1)q, \qquad j = \lfloor h \rfloor, \qquad \alpha = h - j
```

```math
Q(q) = (1 - \alpha)\,p_{(j)} + \alpha\,p_{(\lceil h \rceil)}
```

Using $`P_{05} = Q(0.05)`$ and $`P_{95} = Q(0.95)`$ reduces sensitivity to accidental ultra-light touches and isolated heavy presses compared to naive min/max normalization. The recommended input bounds $`[a, b]`$ add a $`0.02`$ safety margin on each side, clamped to $`[0, 1]`$ and rounded to two decimal places:

```math
a = \mathrm{round}_{0.01}\!\big(\mathrm{clip}_{[0,1]}(P_{05} - 0.02)\big), \qquad b = \mathrm{round}_{0.01}\!\big(\mathrm{clip}_{[0,1]}(P_{95} + 0.02)\big)
```

If the resulting span is narrower than $`0.1`$ ($`b - a < 0.1`$), the interval is expanded by $`0.05`$ on both sides around its midpoint, clamped to $`[0, 1]`$, and rounded while ensuring $`b > a`$. *(Note: if samples cluster near $`0`$ or $`1`$, boundary clipping can still yield a final span slightly below $`0.1`$.)*

### 2.3 Non-Linear Pressure Mapping

Each raw pressure sample $`p`$ is linearly normalized to $`u \in [0, 1]`$, shaped by a selectable curve $`C(u)`$ and power exponent $`\gamma`$, and mapped onto the preset's output range $`[l, h]`$:

```math
u = \mathrm{clip}_{[0,1]}\!\left(\frac{p - a}{b - a}\right), \qquad p' = l + C(u)^{\gamma}(h - l)
```

| Curve (`curve`) | Formula $`C(u)`$ | Writing Feel |
| :--- | :--- | :--- |
| `linear` | $`u`$ | Uniform linear response |
| `soft` | $`1 - (1 - u)^2 = 2u - u^2`$ | Reaches thicker strokes quickly under light pressure |
| `medium` | $`u^2(3 - 2u) = 3u^2 - 2u^3`$ | Smooth S-curve transition (sensitive mid-range, gentle ends) |
| `hard` | $`u^2`$ | Requires firmer pressure to produce thick strokes |

### 2.4 Fallbacks & Lift-Off Protection

- **Invalid or disabled pressure**: If pressure sensitivity is disabled, raw pressure is non-finite or $`\le 0`$, or the input span satisfies $`b - a \le 0`$, mapping returns the clamped `fallback` value. Non-finite or $`\le 0`$ values of $`\gamma`$ fall back to $`1`$; output bounds are clamped to $`[0, 1]`$ and ordered so $`l \le h`$.
- **Final-point pressure inheritance**: During stroke recording (`StrokeBuilder`), even if an intermediate positive-pressure point is dropped by spatial decimation, `lastPositivePressure` is still updated. When the stylus lifts with $`p = 0`$, `addFinal` retains the final point and inherits `lastPositivePressure` so stroke endings do not abruptly jump in width.

---

## 3. Short-Stroke & Thin-Pen Geometry (`geometryVersion = 2`)

Handwritten mathematics relies heavily on dots, subscripts, superscripts, minus signs, and tight hooks. Under `geometryVersion = 2`, [`src/ink/freehand.ts`](../src/ink/freehand.ts) applies four targeted adjustments:

1. **Consecutive duplicate-coordinate collapse**: Adjacent samples with identical coordinates are merged while retaining the latest pressure at that position.
2. **Stationary / single-point taps**: If a collapsed stroke reduces to a single coordinate (zero displacement), it is preserved rather than discarded and rendered as a **16-sided polygon dot**. To avoid faint lift-off pressures shrinking the dot to near-invisibility, its radius uses the **median** of finite mapped pressures $`p'`$:

   ```math
   r = \max\!\big(0.01,\; w\,[0.5 - t(0.5 - p')]\big)
   ```

   where $`w`$ is stroke size and $`t`$ is the thinning factor.
3. **Directional short-stroke densification**: If a stroke has at least two distinct coordinates but fewer than **5 points**, it is not collapsed into a dot. Instead, midpoints (interpolating both position and pressure) are iteratively inserted into the longest segment until 5 points are reached, preserving original endpoints and stroke direction (stopping early if no positive-length segment exists).
4. **Canonical scale normalization**: Because the underlying `perfect-freehand` library uses fixed internal unit thresholds that can distort ultra-thin short strokes, the point sequence is translated to the first point as origin and scaled by:

   ```math
   k = \frac{16}{w}
   ```

   (scaling tapers proportionally to canonical size $`16`$). The outline is computed at canonical scale and scaled back by $`1/k`$ to world coordinates. Strokes with $`w \le 0`$ or insufficient points return empty outlines to avoid division by zero.

### Backward Compatibility & Version Distinction

Existing strokes with `geometryVersion !== 2` (defaulting to `1`) continue using the legacy geometry path so historical notes keep their original appearance. Note that three version concepts in the codebase are distinct:
- Document serialization payload `v2`
- Per-stroke `style snapshot` version
- Outline algorithm `geometryVersion = 2`

A document stored in `v2` payload format does not retroactively migrate legacy strokes to `geometryVersion = 2`.

---

## 4. Five-Step Calibration Workflow

**UI Entry Path**: Open any handwriting/PDF view (or Inline Handwriting modal) → **Pen Box** → **Manage pen presets** → **Edit** (or **Duplicate** / **Add preset**). *(Note: this is distinct from the diagnostic device/stylus text fields in plugin settings.)*

1. **Choose a baseline preset**: Duplicate an existing pen preset (or select the `Balanced pen` recipe as a neutral starting point) and set an approximate base thickness.
2. **Clear and sample on the test pad**: Click **`Clear test pad`** to reset both visual strokes and accumulated pressure samples. On the `640 × 280` SVG test pad, write a short formula or characters with **light, normal, and firm** pressure using your stylus.
3. **Apply the sampled interval**: Verify that at least 20 valid stylus points have been recorded and that $`P_{05}/P_{50}/P_{95}`$ show a meaningful spread, then click **`Use sampled pressure range`**. This enables `pressure.enabled` and fills `inputMin` / `inputMax`.
4. **Fine-tune feel manually**: Adjust one parameter at a time—output floor/ceiling, curve (`linear` / `soft` / `medium` / `hard`), $`\gamma`$, thinning, smoothing, or streamline—while observing subscripts, dots, hooks, and short dashes rather than only long straight lines. *(Keeping start/end taper at `0` is recommended for handwritten math.)*
5. **Save and verify on the main canvas**: Click **`Save preset`**, activate the preset, and validate it on an actual note or PDF page across zoom levels and rapid writing.

---

## 5. Known Limitations

- **Input range only (not full auto-calibration)**: Clicking `Use sampled pressure range` only enables pressure sensitivity and populates `[inputMin, inputMax]`. Output bounds, curve shape, $`\gamma`$, thickness, and smoothing still require manual tuning.
- **Sample weighting & minimum threshold**: The 20-point requirement is only a minimum gate and does not guarantee a representative writing distribution. Statistics are weighted per sample point rather than per stroke, so slow pauses contribute more points.
- **`Undo test stroke` does not remove pressure samples**: `Undo test stroke` removes only the displayed stroke on the test pad; accumulated pressure samples remain in the pool. Always click **`Clear test pad`** before resampling or switching styluses.
- **Near-constant pressure styluses**: For devices that report nearly constant pressure, switch to the **`Even width`** recipe (which disables pressure mapping and uses `fallback`). Clicking `Use sampled pressure range` again will re-enable pressure sensitivity.
- **SVG preview vs. main Canvas rendering**: The test pad reuses the same pressure mapping and outline functions, but renders via SVG (`640 × 280`). It does not exercise the three-layer Canvas compositing, dirty-rectangle updates, zoom transforms, or commit handoff of the main canvas.
- **Immutability of existing strokes & unit labels**: Updating a preset does not rewrite the `style snapshot` of previously committed strokes. Millimeter values shown in the UI are CSS reference conversions rather than physical screen DPI calibrations.