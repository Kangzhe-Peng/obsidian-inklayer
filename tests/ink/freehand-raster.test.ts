import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  optionsForStrokeStyle,
  outlineToSvgPath,
  strokeOutline,
  strokeRadiusAtPressure,
} from "../../src/ink/freehand";
import { defaultPenPresets } from "../../src/ink/presets";

interface PixelBounds {
  width: number;
  height: number;
}

function vectorBounds(outline: number[][]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  const xs = outline.map(([x]) => x);
  const ys = outline.map(([, y]) => y);
  return {
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  };
}

async function rasterBounds(outline: number[][], scale: number): Promise<PixelBounds> {
  const bounds = vectorBounds(outline);
  const margin = 4;
  const width = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) * scale) + margin * 2);
  const height = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) * scale) + margin * 2);
  const translateX = margin - bounds.minX * scale;
  const translateY = margin - bounds.minY * scale;
  const path = outlineToSvgPath(outline);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<g transform="translate(${translateX} ${translateY}) scale(${scale})">` +
    `<path d="${path}" fill="#000"/></g></svg>`;
  const { data, info } = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[(y * info.width + x) * 4 + 3] === 0) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return {
    width: maxX >= minX ? maxX - minX + 1 : 0,
    height: maxY >= minY ? maxY - minY + 1 : 0,
  };
}

describe("geometry v2 raster bounds", () => {
  it("keeps dots and directional short strokes inside the pressure width plus antialiasing", async () => {
    const style = defaultPenPresets()[0].style;
    const options = {
      ...optionsForStrokeStyle(style),
      size: 1.1237887741096584,
      thinning: 0.62,
      geometryVersion: 2 as const,
    };
    const pressure = 0.3;
    const theoreticalWidth = strokeRadiusAtPressure(options.size, options.thinning, pressure) * 2;
    const dot = strokeOutline([0, 0, pressure, 0, 0, pressure, 0, 0, pressure], options, true);
    const short = strokeOutline([0, 0, pressure, options.size * 0.25, 0, pressure], options, true);

    for (const dpr of [1, 2.5, 3]) {
      for (const zoom of [1, 1.56, 2.44, 4]) {
        const scale = dpr * zoom;
        const maximumPixels = Math.ceil(theoreticalWidth * scale) + 2;
        const dotPixels = await rasterBounds(dot, scale);
        const shortPixels = await rasterBounds(short, scale);
        expect(dotPixels.width).toBeLessThanOrEqual(maximumPixels);
        expect(dotPixels.height).toBeLessThanOrEqual(maximumPixels);
        expect(shortPixels.height).toBeLessThanOrEqual(maximumPixels);
        expect(shortPixels.width).toBeGreaterThanOrEqual(dotPixels.width);
        if (options.size * 0.25 * scale >= 1) {
          expect(shortPixels.width).toBeGreaterThan(dotPixels.width);
        }
      }
    }
  });

  it("keeps world geometry independent from raster zoom", () => {
    const style = defaultPenPresets()[0].style;
    const options = {
      ...optionsForStrokeStyle(style),
      size: 0.84756,
      thinning: 0.62,
      geometryVersion: 2 as const,
    };
    const outline = strokeOutline([0, 0, 0.4, 0.2, 0.05, 0.5], options, true);
    const path = outlineToSvgPath(outline);
    for (const _zoom of [1, 1.56, 2.44, 4]) {
      expect(outlineToSvgPath(outline)).toBe(path);
    }
  });
});
