import { describe, expect, it } from 'vitest';
import {
  BASE_DELAY_MS,
  MAX_DELAY_MS,
  POISON_THRESHOLD,
  isPoisoned,
  nextBackoffDelay,
} from '@/sync/backoff';

/** No jitter, so the growth curve itself can be asserted. */
const exact = (attempts: number) => nextBackoffDelay(attempts, { jitter: 0 });

describe('nextBackoffDelay()', () => {
  it('starts at the base delay and doubles', () => {
    expect(exact(0)).toBe(BASE_DELAY_MS);
    expect(exact(1)).toBe(BASE_DELAY_MS * 2);
    expect(exact(2)).toBe(BASE_DELAY_MS * 4);
    expect(exact(3)).toBe(BASE_DELAY_MS * 8);
  });

  it('never exceeds the cap, however many failures there have been', () => {
    for (const attempts of [6, 10, 50, 1_000, Number.MAX_SAFE_INTEGER]) {
      expect(exact(attempts)).toBe(MAX_DELAY_MS);
    }
  });

  it('stays finite for an absurd attempt count', () => {
    // 2 ** 1024 is Infinity, and Math.min(Infinity, cap) happens to work —
    // but Infinity * 0.25 is NaN, which would silently break the jitter path.
    expect(Number.isFinite(nextBackoffDelay(5_000, { random: () => 0.5 }))).toBe(true);
  });

  it('treats a negative or fractional attempt count as the first retry', () => {
    expect(exact(-5)).toBe(BASE_DELAY_MS);
    expect(exact(0.9)).toBe(BASE_DELAY_MS);
  });

  it('jitters downward only, so the cap is a true ceiling', () => {
    const atCap = (random: number) => nextBackoffDelay(20, { jitter: 0.25, random: () => random });
    expect(atCap(0)).toBe(MAX_DELAY_MS);
    expect(atCap(1)).toBe(MAX_DELAY_MS * 0.75);
    expect(atCap(0.5)).toBe(MAX_DELAY_MS * 0.875);
  });

  it('spreads retries across a range rather than returning one value', () => {
    // Without jitter every device that lost connectivity at the same instant
    // retries at the same instant, which is how a recovering server gets
    // knocked over again.
    const delays = new Set(
      Array.from({ length: 50 }, () => nextBackoffDelay(10, { random: Math.random })),
    );
    expect(delays.size).toBeGreaterThan(1);
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(MAX_DELAY_MS * 0.75);
      expect(delay).toBeLessThanOrEqual(MAX_DELAY_MS);
    }
  });
});

describe('isPoisoned()', () => {
  it('is patient before it gives up', () => {
    expect(isPoisoned(0)).toBe(false);
    expect(isPoisoned(POISON_THRESHOLD - 1)).toBe(false);
  });

  it('flags a queue that has failed too many times', () => {
    expect(isPoisoned(POISON_THRESHOLD)).toBe(true);
    expect(isPoisoned(POISON_THRESHOLD + 100)).toBe(true);
  });
});
