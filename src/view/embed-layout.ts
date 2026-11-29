import { optionsForStrokeStyle, penOptions, strokeOutline } from "../ink/freehand";
import type { Bounds, InkDocument, Stroke } from "../model/document";

/**
 * Static embeds are read like inline content, so the leading edge needs a
 * visible paper gutter. The trailing edge stays tight to avoid wasting line
 * width; both sides still retain enough room for anti-aliasing.
 */
export const EMBED_PREVIEW_PAD_LEFT = 12;
export const EMBED_PREVIEW_PAD_RIGHT = 2;
export const EMBED_PREVIEW_PAD_Y = 3;

export function staticStrokeOutline(stroke: Stroke): number[][] {
  const options = stroke.style
    ? optionsForStrokeStyle(stroke.style)
    : penOptions(stroke.size, true);
  return strokeOutline(stroke.pts, options, true);
}

/**
 * Exact visual bounds for a static embed. Point bounds are insufficient for
 * pressure ink because the filled outline extends beyond every sample center.
 */
export function staticPreviewBounds(doc: InkDocument): Bounds | null {
  let result: Bounds | null = null;
  for (const region of doc.regions) {
    for (const stroke of region.strokes) {
      for (const point of staticStrokeOutline(stroke)) {
        const x = point[0];
        const y = point[1];
        result = result
          ? {
              minX: Math.min(result.minX, x),
              minY: Math.min(result.minY, y),
              maxX: Math.max(result.maxX, x),
              maxY: Math.max(result.maxY, y),
            }
          : { minX: x, minY: y, maxX: x, maxY: y };
      }
    }
  }
  return result
    ? {
        minX: result.minX - EMBED_PREVIEW_PAD_LEFT,
        minY: result.minY - EMBED_PREVIEW_PAD_Y,
        maxX: result.maxX + EMBED_PREVIEW_PAD_RIGHT,
        maxY: result.maxY + EMBED_PREVIEW_PAD_Y,
      }
    : null;
}
