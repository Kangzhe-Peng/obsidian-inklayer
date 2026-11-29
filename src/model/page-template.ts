/** Page-background templates shared by settings, toolbar, and the ink surface. */

export type PageTemplate = "plain" | "ruled" | "grid";
export type PageColor = "theme" | `#${string}`;

/** New handwriting documents open with ruled paper at a comfortable 54 px baseline. */
export const DEFAULT_PAGE_TEMPLATE: PageTemplate = "ruled";
export const DEFAULT_PAGE_TEMPLATE_SPACING = 54;
/** Existing documents without a stored color retain theme-adaptive paper. */
export const DEFAULT_PAGE_COLOR: PageColor = "theme";
/** Deliberately small, paper-like palette exposed by the UI. */
export const PAPER_COLOR_PRESETS = {
  "#ffffff": "Pure white",
  "#f3ead8": "Light warm khaki",
  "#edf2df": "Pale khaki green",
  "#111111": "Black",
} as const satisfies Record<`#${string}`, string>;
export const MIN_PAGE_TEMPLATE_SPACING = 12;
export const MAX_PAGE_TEMPLATE_SPACING = 96;

/**
 * Paper geometry persisted with an ink document. The origin is deliberately
 * not exposed in the UI: it fixes the phase of ruled/grid lines in world-space
 * coordinates so a different viewport, device, zoom, or global default cannot
 * slide the paper underneath existing handwriting.
 */
export interface PageTemplateConfigV1 {
  version: 1;
  template: PageTemplate;
  spacing: number;
  originX: number;
  originY: number;
  /** Explicit paper color, or `theme` for the host's current paper color. */
  color: PageColor;
  locked: boolean;
}

export interface PageTemplateScreenMetrics {
  spacingPx: number;
  offsetXPx: number;
  offsetYPx: number;
}

export function normalizePageTemplate(value: unknown): PageTemplate {
  return value === "ruled" || value === "grid" ? value : DEFAULT_PAGE_TEMPLATE;
}

export function normalizePageTemplateSpacing(value: unknown): number {
  const spacing = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(spacing)) return DEFAULT_PAGE_TEMPLATE_SPACING;
  return Math.min(MAX_PAGE_TEMPLATE_SPACING, Math.max(MIN_PAGE_TEMPLATE_SPACING, spacing));
}

export function normalizePageColor(
  value: unknown,
  fallback: PageColor = DEFAULT_PAGE_COLOR,
): PageColor {
  if (value === "theme") return value;
  if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) {
    return value.toLowerCase() as PageColor;
  }
  return fallback;
}

/** Whether monochrome ink and guide lines need their light-on-dark variant. */
export function isPageColorDark(color: PageColor, darkTheme: boolean): boolean {
  if (color === "theme") return darkTheme;
  const value = Number.parseInt(color.slice(1), 16);
  const red = (value >> 16) & 0xff;
  const green = (value >> 8) & 0xff;
  const blue = value & 0xff;
  // WCAG relative luminance threshold, sufficient for choosing ink contrast.
  const channel = (component: number): number => {
    const normalized = component / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
  return luminance < 0.35;
}

export function pageColorCss(color: PageColor): string {
  return color === "theme" ? "var(--background-primary)" : color;
}

export function pageLineColor(color: PageColor, darkTheme: boolean): string {
  return isPageColorDark(color, darkTheme) ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.16)";
}

export function createPageTemplateConfig(
  template: unknown = DEFAULT_PAGE_TEMPLATE,
  spacing: unknown = DEFAULT_PAGE_TEMPLATE_SPACING,
  locked = false,
  color: unknown = DEFAULT_PAGE_COLOR,
): PageTemplateConfigV1 {
  return {
    version: 1,
    template: normalizePageTemplate(template),
    spacing: normalizePageTemplateSpacing(spacing),
    originX: 0,
    originY: 0,
    color: normalizePageColor(color),
    locked,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function normalizePageTemplateConfig(
  value: unknown,
  fallback = createPageTemplateConfig(),
): PageTemplateConfigV1 {
  if (!isRecord(value) || value.version !== 1) return { ...fallback };
  const finiteOrigin = (candidate: unknown, defaultValue: number): number =>
    typeof candidate === "number" && Number.isFinite(candidate) ? candidate : defaultValue;
  return {
    version: 1,
    template: normalizePageTemplate(value.template),
    spacing: normalizePageTemplateSpacing(value.spacing),
    originX: finiteOrigin(value.originX, fallback.originX),
    originY: finiteOrigin(value.originY, fallback.originY),
    color: normalizePageColor(value.color, fallback.color),
    locked: typeof value.locked === "boolean" ? value.locked : fallback.locked,
  };
}

/** Project immutable world-space paper geometry into the current viewport. */
export function pageTemplateScreenMetrics(
  config: PageTemplateConfigV1,
  scale: number,
  paperLeftPx: number,
  paperTopPx: number,
): PageTemplateScreenMetrics {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return {
    spacingPx: config.spacing * safeScale,
    offsetXPx: paperLeftPx + config.originX * safeScale,
    offsetYPx: paperTopPx + config.originY * safeScale,
  };
}
