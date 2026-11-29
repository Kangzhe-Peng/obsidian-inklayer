import { describe, expect, it } from "vitest";
import {
  capHighlighterOpacity,
  defaultPenPresets,
  exportPresetStore,
  importPresetStore,
  normalizePresetList,
  type PenPresetV1,
  uniquePresetId,
  validatePenPreset,
} from "../../src/ink/presets";

describe("default pen presets", () => {
  it("ships the five required math-writing pens", () => {
    const presets = defaultPenPresets();
    expect(presets).toHaveLength(5);
    expect(presets.map((item) => item.id)).toEqual([
      "math-black",
      "body-blue",
      "review-red",
      "highlight-yellow",
      "highlight-green",
    ]);
    expect(presets.every((item) => validatePenPreset(item).length === 0)).toBe(true);
  });

  it("returns independent deep copies", () => {
    const first = defaultPenPresets();
    const second = defaultPenPresets();
    first[0].style.pressure.gamma = 4;
    expect(second[0].style.pressure.gamma).toBe(2.35);
  });

  it("uses the validated C3-B template for every standard color pen", () => {
    const pens = defaultPenPresets().filter((preset) => preset.style.tool === "pen");
    expect(pens).toHaveLength(3);
    for (const preset of pens) {
      expect(preset.style).toMatchObject({
        size: 2.6,
        pressure: {
          enabled: true,
          inputMin: 0.07,
          inputMax: 0.95,
          outputMin: 0.03,
          outputMax: 0.89,
          curve: "soft",
          gamma: 2.35,
          fallback: 0.5,
        },
        freehand: {
          thinning: 0.75,
          smoothing: 0.38,
          streamline: 0.14,
          startTaper: 0,
          endTaper: 0,
          geometryVersion: 2,
        },
      });
    }
    const highlighters = defaultPenPresets().filter(
      (preset) => preset.style.tool === "highlighter",
    );
    expect(highlighters.every((preset) => preset.style.freehand.geometryVersion === 1)).toBe(true);
  });

  it("ships lighter highlighters and caps old presets without raising custom low opacity", () => {
    const presets = defaultPenPresets();
    const highlighters = presets.filter((preset) => preset.style.tool === "highlighter");
    expect(highlighters.map((preset) => preset.style.opacity)).toEqual([0.14, 0.12]);
    highlighters[0].style.opacity = 0.6;
    highlighters[1].style.opacity = 0.12;
    expect(capHighlighterOpacity(highlighters, 0.14).map((preset) => preset.style.opacity)).toEqual(
      [0.14, 0.12],
    );
  });
});

describe("preset import/export", () => {
  it("accepts and round-trips an eraser preset without treating it as a stroke style", () => {
    const eraser: PenPresetV1 = defaultPenPresets()[0];
    eraser.id = "eraser-medium";
    eraser.name = "Medium eraser";
    eraser.style.tool = "eraser";
    eraser.style.size = 32;
    expect(validatePenPreset(eraser)).toEqual([]);
    const imported = importPresetStore(exportPresetStore([eraser], eraser.id));
    expect(imported.presets[0].style.tool).toBe("eraser");
    expect(imported.presets[0].style.size).toBe(32);
  });

  it("round-trips an exported store", () => {
    const presets = defaultPenPresets();
    const imported = importPresetStore(exportPresetStore(presets, "review-red"));
    expect(imported.presets).toEqual(presets);
    expect(imported.activePresetId).toBe("review-red");
  });

  it("upgrades imported legacy pen geometry without changing highlighters", () => {
    const presets = defaultPenPresets();
    delete presets[0].style.freehand.geometryVersion;
    delete presets[3].style.freehand.geometryVersion;
    const imported = importPresetStore(exportPresetStore([presets[0], presets[3]], presets[0].id));
    expect(imported.presets[0].style.freehand.geometryVersion).toBe(2);
    expect(imported.presets[1].style.freehand.geometryVersion).toBe(1);
  });

  it("renames ids that conflict with existing pens", () => {
    const presets = defaultPenPresets();
    const imported = importPresetStore(exportPresetStore([presets[0]], presets[0].id), presets);
    expect(imported.presets[0].id).toBe("math-black-2");
    expect(imported.activePresetId).toBe("math-black-2");
  });

  it("keeps the exported active pen selected when every imported id is renamed", () => {
    const presets = defaultPenPresets();
    const imported = importPresetStore(exportPresetStore(presets, "review-red"), presets);
    expect(imported.presets.map((item) => item.id)).toEqual([
      "math-black-2",
      "body-blue-2",
      "review-red-2",
      "highlight-yellow-2",
      "highlight-green-2",
    ]);
    expect(imported.activePresetId).toBe("review-red-2");
  });

  it("rejects corrupt JSON without returning a partial store", () => {
    expect(() => importPresetStore("{bad json")).toThrow("not valid JSON");
  });

  it("rejects a preset with an invalid pressure range", () => {
    const preset = defaultPenPresets()[0];
    preset.style.pressure.inputMin = 0.8;
    preset.style.pressure.inputMax = 0.2;
    expect(validatePenPreset(preset)).toContain(
      "Pressure input range must be increasing inside 0–1.",
    );
  });
});

describe("preset normalization", () => {
  it("falls back to defaults for missing or wholly invalid settings", () => {
    expect(normalizePresetList(null)).toHaveLength(5);
    expect(normalizePresetList([{ nope: true }])).toHaveLength(5);
  });

  it("upgrades stored legacy pen presets for future strokes only", () => {
    const presets = defaultPenPresets();
    delete presets[0].style.freehand.geometryVersion;
    delete presets[3].style.freehand.geometryVersion;
    const normalized = normalizePresetList(presets);
    expect(normalized[0].style.freehand.geometryVersion).toBe(2);
    expect(normalized[3].style.freehand.geometryVersion).toBe(1);
  });

  it("creates stable conflict-free ids", () => {
    expect(uniquePresetId("Math Black", new Set(["math-black", "math-black-2"]))).toBe(
      "math-black-3",
    );
  });
});
