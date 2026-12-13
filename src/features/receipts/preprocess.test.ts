import { describe, expect, it } from 'vitest';
import {
  MAX_WIDTH,
  adaptiveThreshold,
  integralImage,
  luminance,
  scaledSize,
  toGrey,
} from '@/features/receipts/preprocess';

/**
 * The pixel maths is tested on plain arrays. The canvas wrapper around it is
 * left to the end-to-end path, because testing `drawImage` would be testing
 * jsdom rather than this code.
 */

/** Build an RGBA buffer from a grid of greyscale values. */
function rgbaFrom(grid: readonly (readonly number[])[]): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const height = grid.length;
  const width = grid[0]?.length ?? 0;
  const data = new Uint8ClampedArray(width * height * 4);
  grid.forEach((row, y) => {
    row.forEach((value, x) => {
      const at = (y * width + x) * 4;
      data[at] = value;
      data[at + 1] = value;
      data[at + 2] = value;
      data[at + 3] = 255;
    });
  });
  return { data, width, height };
}

describe('luminance()', () => {
  it('maps black and white to the ends of the range', () => {
    expect(luminance(0, 0, 0)).toBe(0);
    expect(luminance(255, 255, 255)).toBe(255);
  });

  it('weights green most and blue least, as the eye does', () => {
    // A flat average would call these three equally bright, and coloured ink
    // on a receipt would lose the contrast a person can plainly see.
    const red = luminance(255, 0, 0);
    const green = luminance(0, 255, 0);
    const blue = luminance(0, 0, 255);
    expect(green).toBeGreaterThan(red);
    expect(red).toBeGreaterThan(blue);
  });
});

describe('toGrey()', () => {
  it('produces one value per pixel', () => {
    const { data, width, height } = rgbaFrom([
      [0, 128],
      [255, 64],
    ]);
    expect(Array.from(toGrey(data, width, height))).toEqual([0, 128, 255, 64]);
  });
});

describe('integralImage()', () => {
  it('accumulates the sum of every pixel above and to the left', () => {
    const grey = new Uint8ClampedArray([1, 2, 3, 4]);
    const table = integralImage(grey, 2, 2);
    // Padded by one row and column of zeros, so index (y+1, x+1) is the sum
    // of the rectangle from the origin.
    expect(table[1 * 3 + 1]).toBe(1);
    expect(table[1 * 3 + 2]).toBe(3);
    expect(table[2 * 3 + 1]).toBe(4);
    expect(table[2 * 3 + 2]).toBe(10);
  });

  it('stays exact for an image large enough to overflow 32 bits', () => {
    // 10 000 000 pixels of pure white sum to 2.55e9, past the 2^31 mark. With
    // an integer table this silently wraps and the thresholds come out
    // nonsense across the bottom of the image.
    const width = 4_000;
    const height = 2_500;
    const grey = new Uint8ClampedArray(width * height).fill(255);
    const table = integralImage(grey, width, height);
    expect(table[table.length - 1]).toBe(255 * width * height);
  });
});

describe('adaptiveThreshold()', () => {
  it('returns only pure black or pure white', () => {
    const grey = new Uint8ClampedArray([10, 90, 170, 250, 30, 200, 120, 60, 210]);
    const out = adaptiveThreshold(grey, 3, 3, 1, 5);
    for (const value of out) {
      expect([0, 255]).toContain(value);
    }
  });

  it('leaves flat paper white instead of speckling it', () => {
    // Every pixel equals its local mean, so without the bias this would be
    // decided by rounding noise and OCR would read a page of punctuation.
    const grey = new Uint8ClampedArray(400).fill(200);
    const out = adaptiveThreshold(grey, 20, 20);
    expect(Array.from(out).every((value) => value === 255)).toBe(true);
  });

  it('finds dark text on light paper', () => {
    const grid: number[][] = Array.from({ length: 20 }, () =>
      Array.from({ length: 20 }, () => 220),
    );
    // A dark horizontal stroke.
    for (let x = 4; x < 16; x += 1) {
      const row = grid[10];
      if (row !== undefined) {
        row[x] = 40;
      }
    }
    const { data, width, height } = rgbaFrom(grid);
    const out = adaptiveThreshold(toGrey(data, width, height), width, height, 4, 10);

    expect(out[10 * width + 10]).toBe(0);
    expect(out[2 * width + 2]).toBe(255);
  });

  it('keeps text readable across a lighting gradient', () => {
    // The case a global threshold gets wrong. The left of the receipt is lit
    // and the right is in shadow; text on the dark side is still darker than
    // the paper beside it, and a local comparison finds it while a single
    // cutoff would flood the shadowed half solid black.
    const width = 60;
    const height = 20;
    const grid: number[][] = Array.from({ length: height }, () =>
      Array.from({ length: width }, (_, x) => 240 - Math.round((x / (width - 1)) * 180)),
    );
    // Two strokes: one in the bright area, one deep in the shadow.
    for (const centre of [10, 50]) {
      for (let y = 8; y < 12; y += 1) {
        const row = grid[y];
        if (row !== undefined) {
          const base = row[centre] ?? 0;
          row[centre] = Math.max(0, base - 60);
        }
      }
    }

    const { data } = rgbaFrom(grid);
    const out = adaptiveThreshold(toGrey(data, width, height), width, height, 5, 8);

    expect(out[9 * width + 10]).toBe(0);
    expect(out[9 * width + 50]).toBe(0);
    // And the shadowed paper beside the dark stroke is still paper.
    expect(out[2 * width + 55]).toBe(255);
  });
});

describe('scaledSize()', () => {
  it('leaves a small image alone', () => {
    expect(scaledSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it('caps the width and keeps the aspect ratio', () => {
    expect(scaledSize(4_000, 3_000)).toEqual({ width: MAX_WIDTH, height: 1_125 });
  });

  it('handles a tall receipt photograph', () => {
    const { width, height } = scaledSize(3_024, 4_032);
    expect(width).toBe(MAX_WIDTH);
    expect(height).toBe(2_000);
  });

  it('never rounds a dimension down to zero', () => {
    expect(scaledSize(10_000, 1).height).toBe(1);
  });
});
