/**
 * Preparing a photograph for OCR.
 *
 * Tesseract was built for scanned documents: clean black text on flat white
 * paper. A phone photo of a till receipt is none of those things — it is grey,
 * unevenly lit, often slightly out of focus, and frequently 4000 px wide for
 * text that is 20 px tall. Feeding it in raw gives poor results and takes a
 * long time doing it.
 *
 * Three steps, each addressing one of those problems:
 *
 * 1. **Downscale** to a working width. Beyond roughly 1500 px the extra pixels
 *    add recognition time without adding legibility, and on a phone that time
 *    is the difference between usable and abandoned.
 * 2. **Greyscale**, with luminance weights rather than a flat average, so
 *    coloured ink and highlights keep the contrast the eye sees.
 * 3. **Local adaptive threshold** to pure black and white. This is the step
 *    that matters most, and it is local rather than global on purpose: a
 *    single cutoff across the whole image turns the shadowed half of a curled
 *    receipt solid black and loses every word in it.
 *
 * The pixel maths is separated from the canvas so it can be tested on plain
 * arrays, with no DOM.
 */

/** Above this width, more pixels cost time without improving the reading. */
export const MAX_WIDTH = 1_500;

/**
 * Radius of the neighbourhood each pixel is compared against.
 *
 * Wide enough to span a character and its surrounding paper, narrow enough to
 * track a lighting gradient. Too small and the inside of a thick stroke looks
 * like background; too large and it degenerates into a global threshold.
 */
export const WINDOW_RADIUS = 12;

/**
 * How far below the local mean a pixel must sit to count as ink.
 *
 * Without this bias, flat paper — where every pixel is close to the local mean
 * — turns into a field of random speckle, which OCR reads as punctuation.
 */
export const THRESHOLD_BIAS = 10;

/** Rec. 709 luminance: how bright a colour actually looks. */
export function luminance(r: number, g: number, b: number): number {
  return Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
}

/** Greyscale intensities, one per pixel, from RGBA bytes. */
export function toGrey(data: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  const grey = new Uint8ClampedArray(width * height);
  for (let i = 0; i < grey.length; i += 1) {
    const at = i * 4;
    grey[i] = luminance(data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0);
  }
  return grey;
}

/**
 * Summed-area table, so each pixel's local mean costs four lookups.
 *
 * The naive version re-adds every pixel in the window for every pixel, which
 * at radius 12 is 625 additions each — around 900 million for a 1500×800
 * image, and several seconds of a frozen tab. This makes it linear.
 *
 * `Float64Array`, not `Uint32Array`: the bottom-right corner of the table sums
 * every pixel in the image, which for a large photo overflows 32 bits.
 */
export function integralImage(
  grey: Uint8ClampedArray,
  width: number,
  height: number,
): Float64Array {
  // One extra row and column of zeros, so the window maths needs no bounds
  // checks at the top and left edges.
  const table = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      rowSum += grey[y * width + x] ?? 0;
      const above = table[y * (width + 1) + (x + 1)] ?? 0;
      table[(y + 1) * (width + 1) + (x + 1)] = above + rowSum;
    }
  }
  return table;
}

/**
 * Threshold each pixel against the mean of its neighbourhood.
 *
 * Returns 0 (ink) or 255 (paper) per pixel.
 */
export function adaptiveThreshold(
  grey: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number = WINDOW_RADIUS,
  bias: number = THRESHOLD_BIAS,
): Uint8ClampedArray {
  const table = integralImage(grey, width, height);
  const out = new Uint8ClampedArray(width * height);
  const stride = width + 1;

  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width - 1, x + radius);

      // Inclusion–exclusion over the summed-area table.
      const total =
        (table[(bottom + 1) * stride + (right + 1)] ?? 0) -
        (table[top * stride + (right + 1)] ?? 0) -
        (table[(bottom + 1) * stride + left] ?? 0) +
        (table[top * stride + left] ?? 0);

      const count = (bottom - top + 1) * (right - left + 1);
      const mean = total / count;
      const value = grey[y * width + x] ?? 0;
      out[y * width + x] = value < mean - bias ? 0 : 255;
    }
  }

  return out;
}

/** Expand single-channel values back into RGBA for a canvas. */
export function toRgba(mono: Uint8ClampedArray, width: number, height: number): ImageData {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < mono.length; i += 1) {
    const value = mono[i] ?? 0;
    const at = i * 4;
    rgba[at] = value;
    rgba[at + 1] = value;
    rgba[at + 2] = value;
    rgba[at + 3] = 255;
  }
  return new ImageData(rgba, width, height);
}

/** Target size that preserves aspect ratio and respects {@link MAX_WIDTH}. */
export function scaledSize(
  width: number,
  height: number,
  maxWidth: number = MAX_WIDTH,
): { width: number; height: number } {
  if (width <= maxWidth) {
    return { width, height };
  }
  const ratio = maxWidth / width;
  return { width: maxWidth, height: Math.max(1, Math.round(height * ratio)) };
}

/**
 * Run the whole pipeline over a loaded image and return a canvas ready for
 * Tesseract.
 *
 * Takes a decoded bitmap rather than a File so the caller controls decoding,
 * and so this stays callable from a test with a stub.
 */
export function preprocessToCanvas(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
): HTMLCanvasElement {
  const { width, height } = scaledSize(sourceWidth, sourceHeight);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (context === null) {
    throw new Error('This browser could not prepare the image for scanning');
  }

  // White, not transparent: the threshold step treats 255 as paper, and
  // transparent pixels would read as ink.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);

  const { data } = context.getImageData(0, 0, width, height);
  const grey = toGrey(data, width, height);
  const mono = adaptiveThreshold(grey, width, height);
  context.putImageData(toRgba(mono, width, height), 0, 0);

  return canvas;
}
