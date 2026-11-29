import type { Tool } from "./stroke-style";

/** CSS reference conversion used only for a human-friendly thickness readout. */
export const CSS_PX_PER_MM = 96 / 25.4;
export const MIN_PEN_THICKNESS_MM = 0.15;
export const MAX_PEN_THICKNESS_MM = 1.5;
export const MIN_HIGHLIGHTER_THICKNESS_MM = 0.5;
export const MAX_HIGHLIGHTER_THICKNESS_MM = 6;

export function cssPxToMm(size: number): number {
  return size / CSS_PX_PER_MM;
}

export function mmToCssPx(mm: number): number {
  return mm * CSS_PX_PER_MM;
}

export function drawingThicknessRange(tool: Tool): { min: number; max: number } {
  return tool === "highlighter"
    ? { min: MIN_HIGHLIGHTER_THICKNESS_MM, max: MAX_HIGHLIGHTER_THICKNESS_MM }
    : { min: MIN_PEN_THICKNESS_MM, max: MAX_PEN_THICKNESS_MM };
}

/** Map the UI's even 0..1000 track to a useful, tool-specific millimetre range. */
export function thicknessToSlider(sizeCssPx: number, tool: Tool): number {
  const { min, max } = drawingThicknessRange(tool);
  const mm = Math.min(max, Math.max(min, cssPxToMm(sizeCssPx)));
  return Math.round(((mm - min) / (max - min)) * 1000);
}

export function sliderToThickness(value: number, tool: Tool): number {
  const { min, max } = drawingThicknessRange(tool);
  const normalized = Math.min(1000, Math.max(0, value)) / 1000;
  return mmToCssPx(min + (max - min) * normalized);
}

export function formatThicknessMm(sizeCssPx: number): string {
  const mm = cssPxToMm(sizeCssPx);
  return `${mm
    .toFixed(mm < 1 ? 2 : 1)
    .replace(/0+$/, "")
    .replace(/\.$/, "")} mm`;
}

/**
 * Presets describe thickness at fit-to-width. Convert that screen reference
 * into stable world geometry so PDF pages do not multiply the pen width by
 * their much larger fit scale, while drawing at another zoom stays consistent.
 */
export function referenceThicknessToWorld(sizeCssPx: number, fitScale: number): number {
  return sizeCssPx / Math.max(0.05, fitScale);
}
