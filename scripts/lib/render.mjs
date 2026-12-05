/**
 * SVG rasterization helpers built on @resvg/resvg-js.
 */

import { Resvg } from '@resvg/resvg-js';
import { PNG } from 'pngjs';

/** Render an SVG document to a PNG buffer at the given square pixel size. */
export function renderSvg(svg, size) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: size },
    font: { loadSystemFonts: false },
  });
  return resvg.render().asPng();
}

/** Decode a PNG into raw RGBA pixels. */
export function pngToRgba(png) {
  return PNG.sync.read(png);
}

/** Encode RGBA pixels back into a PNG buffer. */
export function rgbaToPng(image) {
  // pngjs ignores a `data` option in the constructor, so the buffer has to
  // be assigned afterwards.
  const png = new PNG({ width: image.width, height: image.height });
  png.data = image.data;
  return PNG.sync.write(png);
}

/**
 * Place a rendered glyph onto a larger, fully transparent square canvas.
 * Windows scales every cursor canvas to the system cursor size (32px at
 * 100% scaling), so smaller cursors have to be drawn as a small glyph
 * inside a standard-size canvas. The glyph sits centered; hotspot
 * coordinates must be shifted by the caller.
 */
export function composeOnCanvas(rgba, canvas, pad) {
  const composed = {
    width: canvas,
    height: canvas,
    data: Buffer.alloc(canvas * canvas * 4),
  };
  const stride = rgba.width * 4;
  for (let y = 0; y < rgba.height; y += 1) {
    rgba.data.copy(
      composed.data,
      ((y + pad) * canvas + pad) * 4,
      y * stride,
      y * stride + stride,
    );
  }
  return composed;
}

/**
 * Bounding box of all visibly painted pixels (alpha above a small threshold,
 * so fully transparent anti-aliasing fringe does not skew the box).
 */
export function alphaBoundingBox({ data, width, height }) {
  let xmin = width;
  let xmax = -1;
  let ymin = height;
  let ymax = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < xmin) xmin = x;
        if (x > xmax) xmax = x;
        if (y < ymin) ymin = y;
        if (y > ymax) ymax = y;
      }
    }
  }
  if (xmax === -1) throw new Error('alphaBoundingBox: image is fully transparent');
  return { xmin, xmax, ymin, ymax, width, height };
}
