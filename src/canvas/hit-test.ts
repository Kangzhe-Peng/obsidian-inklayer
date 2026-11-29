/**
 * Pure hit-testing geometry: point-near-stroke (eraser / tap-select),
 * stroke-in-rect (box-select), and bounds intersection (culling / broad phase).
 * No DOM.
 */

import {
  type Bounds,
  type CanvasImage,
  type Stroke,
  POINT_STRIDE,
  imageBounds,
  strokeBounds,
} from "../model/document";

/** Axis-aligned rectangle; same shape as {@link Bounds}. */
export type Rect = Bounds;
export interface PolygonPoint {
  x: number;
  y: number;
}

/** Build a normalized rect from two opposite corners. */
export function rectFromCorners(x0: number, y0: number, x1: number, y1: number): Rect {
  return {
    minX: Math.min(x0, x1),
    minY: Math.min(y0, y1),
    maxX: Math.max(x0, x1),
    maxY: Math.max(y0, y1),
  };
}

export function boundsIntersect(a: Bounds, b: Bounds): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

/** Axis-aligned bounds for a freehand polygon. */
export function polygonBounds(points: readonly PolygonPoint[]): Bounds | null {
  if (points.length === 0) return null;
  let minX = points[0].x;
  let minY = points[0].y;
  let maxX = minX;
  let maxY = minY;
  for (let i = 1; i < points.length; i++) {
    minX = Math.min(minX, points[i].x);
    minY = Math.min(minY, points[i].y);
    maxX = Math.max(maxX, points[i].x);
    maxY = Math.max(maxY, points[i].y);
  }
  return { minX, minY, maxX, maxY };
}

export function pointInBounds(x: number, y: number, b: Bounds): boolean {
  return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
}

/** Images use rectangular hit targets for click-selection. */
export function imageHitByPoint(image: CanvasImage, x: number, y: number): boolean {
  return pointInBounds(x, y, imageBounds(image));
}

/** Marquee-select an image when its centre lies inside the rectangle. */
export function imageCenterInRect(image: CanvasImage, rect: Rect): boolean {
  return pointInBounds(image.x + image.width / 2, image.y + image.height / 2, rect);
}

/** Free-lasso-select an image when its centre lies inside the polygon. */
export function imageCenterInPolygon(
  image: CanvasImage,
  polygon: readonly PolygonPoint[],
): boolean {
  return pointInPolygon(image.x + image.width / 2, image.y + image.height / 2, polygon);
}

/** Ray-cast point-in-polygon test that treats the polygon edge as inside. */
export function pointInPolygon(x: number, y: number, polygon: readonly PolygonPoint[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[j];
    const b = polygon[i];
    if (distToSegmentSq(x, y, a.x, a.y, b.x, b.y) <= 1e-8) return true;
    const crosses = b.y > y !== a.y > y;
    if (crosses && x < ((a.x - b.x) * (y - b.y)) / (a.y - b.y) + b.x) inside = !inside;
  }
  return inside;
}

function orientation(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const abC = orientation(ax, ay, bx, by, cx, cy);
  const abD = orientation(ax, ay, bx, by, dx, dy);
  const cdA = orientation(cx, cy, dx, dy, ax, ay);
  const cdB = orientation(cx, cy, dx, dy, bx, by);
  if (Math.abs(abC) <= 1e-8 && distToSegmentSq(cx, cy, ax, ay, bx, by) <= 1e-8) return true;
  if (Math.abs(abD) <= 1e-8 && distToSegmentSq(dx, dy, ax, ay, bx, by) <= 1e-8) return true;
  if (Math.abs(cdA) <= 1e-8 && distToSegmentSq(ax, ay, cx, cy, dx, dy) <= 1e-8) return true;
  if (Math.abs(cdB) <= 1e-8 && distToSegmentSq(bx, by, cx, cy, dx, dy) <= 1e-8) return true;
  return abC > 0 !== abD > 0 && cdA > 0 !== cdB > 0;
}

/** Squared distance from point (px,py) to segment (ax,ay)-(bx,by). */
export function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

/** True if (x,y) lies within `radius` of any part of the stroke. */
export function strokeHitByPoint(stroke: Stroke, x: number, y: number, radius: number): boolean {
  const bounds = strokeBounds(stroke);
  if (!bounds) return false;
  if (
    x < bounds.minX - radius ||
    x > bounds.maxX + radius ||
    y < bounds.minY - radius ||
    y > bounds.maxY + radius
  ) {
    return false;
  }

  const { pts } = stroke;
  const r2 = radius * radius;
  if (pts.length === POINT_STRIDE) {
    const dx = pts[0] - x;
    const dy = pts[1] - y;
    return dx * dx + dy * dy <= r2;
  }
  for (let i = 0; i + 2 * POINT_STRIDE - 1 < pts.length; i += POINT_STRIDE) {
    if (
      distToSegmentSq(x, y, pts[i], pts[i + 1], pts[i + POINT_STRIDE], pts[i + POINT_STRIDE + 1]) <=
      r2
    ) {
      return true;
    }
  }
  return false;
}

/** True if any of the stroke's points lie inside `rect` (lenient box-select). */
export function strokeIntersectsRect(stroke: Stroke, rect: Rect): boolean {
  const bounds = strokeBounds(stroke);
  if (!bounds || !boundsIntersect(bounds, rect)) return false;
  const { pts } = stroke;
  for (let i = 0; i < pts.length; i += POINT_STRIDE) {
    if (pointInBounds(pts[i], pts[i + 1], rect)) return true;
  }
  return false;
}

/**
 * Lenient free-lasso selection: select a stroke when one of its samples is
 * inside the closed polygon or one of its segments crosses the polygon edge.
 */
export function strokeIntersectsPolygon(
  stroke: Stroke,
  polygon: readonly PolygonPoint[],
  bounds: Bounds | null = polygonBounds(polygon),
): boolean {
  if (polygon.length < 3 || !bounds) return false;
  const strokeBox = strokeBounds(stroke);
  if (!strokeBox || !boundsIntersect(strokeBox, bounds)) return false;

  const { pts } = stroke;
  for (let i = 0; i < pts.length; i += POINT_STRIDE) {
    if (pointInPolygon(pts[i], pts[i + 1], polygon)) return true;
  }
  for (let i = 0; i + POINT_STRIDE < pts.length; i += POINT_STRIDE) {
    const ax = pts[i];
    const ay = pts[i + 1];
    const bx = pts[i + POINT_STRIDE];
    const by = pts[i + POINT_STRIDE + 1];
    for (let p = 0, q = polygon.length - 1; p < polygon.length; q = p++) {
      if (
        segmentsIntersect(ax, ay, bx, by, polygon[q].x, polygon[q].y, polygon[p].x, polygon[p].y)
      ) {
        return true;
      }
    }
  }
  return false;
}
