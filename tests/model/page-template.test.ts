import { describe, expect, it } from "vitest";
import {
  createPageTemplateConfig,
  DEFAULT_PAGE_TEMPLATE,
  DEFAULT_PAGE_TEMPLATE_SPACING,
  isPageColorDark,
  normalizePageColor,
  normalizePageTemplateConfig,
  normalizePageTemplate,
  normalizePageTemplateSpacing,
  PAPER_COLOR_PRESETS,
  pageTemplateScreenMetrics,
} from "../../src/model/page-template";

describe("page template settings", () => {
  it("uses ruled paper with 54 px spacing for new handwriting documents", () => {
    expect(DEFAULT_PAGE_TEMPLATE).toBe("ruled");
    expect(DEFAULT_PAGE_TEMPLATE_SPACING).toBe(54);
    expect(createPageTemplateConfig()).toMatchObject({
      template: "ruled",
      spacing: 54,
    });
  });

  it("keeps the supported templates and falls back to the configured default", () => {
    expect(normalizePageTemplate("ruled")).toBe("ruled");
    expect(normalizePageTemplate("grid")).toBe("grid");
    expect(normalizePageTemplate("dots")).toBe(DEFAULT_PAGE_TEMPLATE);
  });

  it("clamps spacing and rejects non-numeric persisted values", () => {
    expect(normalizePageTemplateSpacing(4)).toBe(12);
    expect(normalizePageTemplateSpacing(140)).toBe(96);
    expect(normalizePageTemplateSpacing("40")).toBe(40);
    expect(normalizePageTemplateSpacing("bad")).toBe(DEFAULT_PAGE_TEMPLATE_SPACING);
  });

  it("preserves a fixed world-space origin and lock state", () => {
    const config = normalizePageTemplateConfig({
      ...createPageTemplateConfig("ruled", 40, true),
      originX: 7.5,
      originY: 11.25,
    });
    expect(config).toEqual({
      version: 1,
      template: "ruled",
      spacing: 40,
      originX: 7.5,
      originY: 11.25,
      color: "theme",
      locked: true,
    });
  });

  it("normalizes paper color and chooses contrast from the stored paper", () => {
    expect(normalizePageColor("#FFF4D6")).toBe("#fff4d6");
    expect(normalizePageColor("theme")).toBe("theme");
    expect(normalizePageColor("red", "#ffffff")).toBe("#ffffff");
    expect(isPageColorDark("#101820", false)).toBe(true);
    expect(isPageColorDark("#fff4d6", true)).toBe(false);
    expect(isPageColorDark("theme", true)).toBe(true);
  });

  it("exposes only the four requested paper-like choices", () => {
    expect(PAPER_COLOR_PRESETS).toEqual({
      "#ffffff": "Pure white",
      "#f3ead8": "Light warm khaki",
      "#edf2df": "Pale khaki green",
      "#111111": "Black",
    });
  });

  it("keeps every line on the same world coordinate across viewport changes", () => {
    const config = {
      ...createPageTemplateConfig("grid", 36, true),
      originX: 4,
      originY: 9,
    };
    const worldLine = config.originY + 7 * config.spacing;
    for (const viewport of [
      { scale: 0.75, paperTop: 130 },
      { scale: 1, paperTop: -240 },
      { scale: 2.25, paperTop: 18 },
    ]) {
      const metrics = pageTemplateScreenMetrics(config, viewport.scale, 0, viewport.paperTop);
      const screenLine = metrics.offsetYPx + 7 * metrics.spacingPx;
      expect((screenLine - viewport.paperTop) / viewport.scale).toBeCloseTo(worldLine, 10);
    }
  });
});
