import { describe, expect, it } from 'vitest';
import {
  MAX_AMOUNT_PAISE,
  MoneyError,
  addPaise,
  absPaise,
  comparePaise,
  formatPaise,
  formatPaiseForUpi,
  formatPaiseShort,
  isPaise,
  negatePaise,
  paise,
  paiseToRupees,
  parseAmountToPaise,
  rupeesToPaise,
  signedPaise,
  splitByPercent,
  splitByShares,
  splitEqually,
  subtractPaise,
  sumPaise,
  validateExactSplit,
  type Paise,
} from './money';

/** Test helper: build a `Paise` without re-validating in every assertion. */
const p = (value: number): Paise => signedPaise(value);
const ZERO = p(0);

describe('paise()', () => {
  it('accepts whole, non-negative amounts', () => {
    expect(paise(0)).toBe(0);
    expect(paise(1250)).toBe(1250);
    expect(paise(MAX_AMOUNT_PAISE)).toBe(MAX_AMOUNT_PAISE);
  });

  it.each<[string, number]>([
    ['a fractional amount', 12.5],
    ['a negative amount', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an amount above the ceiling', MAX_AMOUNT_PAISE + 1],
  ])('rejects %s', (_label, value) => {
    expect(() => paise(value)).toThrow(MoneyError);
  });

  it('explains how to convert rupees when given a decimal', () => {
    expect(() => paise(12.5)).toThrow(/parseAmountToPaise/);
  });
});

describe('isPaise()', () => {
  it('narrows only valid amounts', () => {
    expect(isPaise(1250)).toBe(true);
    expect(isPaise(0)).toBe(true);
    expect(isPaise(-1)).toBe(false);
    expect(isPaise(12.5)).toBe(false);
    expect(isPaise('1250')).toBe(false);
    expect(isPaise(null)).toBe(false);
    expect(isPaise(undefined)).toBe(false);
  });
});

describe('signedPaise()', () => {
  it('allows negatives, for balances', () => {
    expect(signedPaise(-45000)).toBe(-45000);
  });

  it('still rejects fractions', () => {
    expect(() => signedPaise(-45.5)).toThrow(MoneyError);
  });
});

describe('rupeesToPaise() / paiseToRupees()', () => {
  it('converts whole and fractional rupees', () => {
    expect(rupeesToPaise(12.5)).toBe(1250);
    expect(rupeesToPaise(1)).toBe(100);
    expect(rupeesToPaise(0)).toBe(0);
    expect(paiseToRupees(p(1250))).toBe(12.5);
  });

  it('rounds half away from zero, symmetrically across zero', () => {
    expect(rupeesToPaise(0.005)).toBe(1);
    expect(rupeesToPaise(-0.005)).toBe(-1);
    expect(rupeesToPaise(1.555)).toBe(156);
    expect(rupeesToPaise(-1.555)).toBe(-156);
  });

  it('round-trips every amount up to a rupee', () => {
    for (let value = 0; value <= 100; value += 1) {
      expect(rupeesToPaise(paiseToRupees(p(value)))).toBe(value);
    }
  });

  it('survives the classic float trap', () => {
    // 0.1 + 0.2 === 0.30000000000000004; as paise it is exactly 30.
    expect(addPaise(rupeesToPaise(0.1), rupeesToPaise(0.2))).toBe(30);
  });
});

describe('parseAmountToPaise()', () => {
  it.each<[string, number]>([
    ['1250', 125_000],
    ['12.50', 1250],
    ['12.5', 1250],
    ['0.05', 5],
    ['.5', 50],
    ['0', 0],
    ['₹1,23,456.00', 12_345_600],
    ['  ₹ 450 ', 45_000],
    ['Rs 450', 45_000],
    ['Rs. 450', 45_000],
    ['INR 450', 45_000],
    ['1,250.50', 125_050],
    ['1,234,567', 123_456_700],
    ['8.37', 837],
  ])('parses %s to %i paise', (input, expected) => {
    const result = parseAmountToPaise(input);
    expect(result).toEqual({ ok: true, value: expected });
  });

  it('parses decimals exactly, where float maths would not', () => {
    // Math.round(8.345 * 100) is 834 because 8.345 is really 8.34499...;
    // parsing the parts as integers gives the digits the user actually typed.
    const result = parseAmountToPaise('8.34');
    expect(result).toEqual({ ok: true, value: 834 });
  });

  it.each<[string, string]>([
    ['', 'Enter an amount'],
    ['   ', 'Enter an amount'],
    ['abc', 'Enter a valid amount like 1250 or 1,250.50'],
    ['-50', 'Amount cannot be negative'],
    ['12.345', 'Amounts go down to paise — at most 2 decimal places'],
    ['1.2.3', 'Enter a valid amount like 1250 or 1,250.50'],
    ['12,34', 'Enter a valid amount like 1250 or 1,250.50'],
    ['1,2,3', 'Enter a valid amount like 1250 or 1,250.50'],
    ['.', 'Enter a valid amount like 1250 or 1,250.50'],
    ['12.ab', 'Enter a valid amount like 1250 or 1,250.50'],
    ['99999999999999', 'That amount is too large'],
  ])('rejects %o with a message the UI can show', (input, error) => {
    expect(parseAmountToPaise(input)).toEqual({ ok: false, error });
  });

  it('never returns a non-integer', () => {
    for (const input of ['1', '1.1', '1.01', '99.99', '1,23,456.78']) {
      const result = parseAmountToPaise(input);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(Number.isInteger(result.value)).toBe(true);
      }
    }
  });
});

describe('arithmetic', () => {
  it('adds, subtracts, negates and sums', () => {
    expect(addPaise(p(1250), p(750))).toBe(2000);
    expect(subtractPaise(p(1250), p(2000))).toBe(-750);
    expect(negatePaise(p(1250))).toBe(-1250);
    expect(absPaise(p(-1250))).toBe(1250);
    expect(sumPaise([p(100), p(200), p(300)])).toBe(600);
  });

  it('sums an empty list to zero', () => {
    expect(sumPaise([])).toBe(0);
  });

  it('sorts ascending with comparePaise', () => {
    const amounts = [p(300), p(-100), p(200)];
    expect([...amounts].sort(comparePaise)).toEqual([-100, 200, 300]);
  });
});

describe('splitEqually()', () => {
  it('splits evenly when it divides exactly', () => {
    expect(splitEqually(p(90000), 3)).toEqual([30_000, 30_000, 30_000]);
  });

  it('gives leftover paise to the earliest members', () => {
    expect(splitEqually(p(1000), 3)).toEqual([334, 333, 333]);
    expect(splitEqually(p(100), 3)).toEqual([34, 33, 33]);
    expect(splitEqually(p(10), 4)).toEqual([3, 3, 2, 2]);
  });

  it('handles one member and zero amounts', () => {
    expect(splitEqually(p(1250), 1)).toEqual([1250]);
    expect(splitEqually(p(0), 4)).toEqual([0, 0, 0, 0]);
  });

  it('can split less than one paisa per member', () => {
    expect(splitEqually(p(2), 5)).toEqual([1, 1, 0, 0, 0]);
  });

  it('always sums to the total, for every size and amount', () => {
    for (let parts = 1; parts <= 25; parts += 1) {
      for (const total of [0, 1, 7, 99, 100, 101, 999, 123_457, 99_999_999]) {
        const shares = splitEqually(p(total), parts);
        expect(shares).toHaveLength(parts);
        expect(sumPaise(shares)).toBe(total);
        // No share is ever more than a paisa away from any other.
        expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
      }
    }
  });

  it('is deterministic — same input, same output', () => {
    expect(splitEqually(p(10_000), 7)).toEqual(splitEqually(p(10_000), 7));
  });

  it.each([0, -1, 2.5, Number.NaN])('rejects an invalid part count: %o', (parts) => {
    expect(() => splitEqually(p(1000), parts)).toThrow(MoneyError);
  });
});

describe('splitByShares()', () => {
  it('splits in proportion to weights', () => {
    expect(splitByShares(p(30_000), [2, 1])).toEqual([20_000, 10_000]);
    expect(splitByShares(p(60_000), [1, 2, 3])).toEqual([10_000, 20_000, 30_000]);
  });

  it('gives rounding leftovers to the earliest weighted member', () => {
    // 1000 paise over weights 1:1:1 → 333 each, 1 paisa left over.
    expect(splitByShares(p(1000), [1, 1, 1])).toEqual([334, 333, 333]);
  });

  it('excludes zero-weight members, including from the remainder', () => {
    const shares = splitByShares(p(1000), [0, 1, 1, 1]);
    expect(shares[0]).toBe(0);
    expect(shares).toEqual([0, 334, 333, 333]);
    expect(sumPaise(shares)).toBe(1000);
  });

  it('always sums to the total across many weight shapes', () => {
    const shapes = [
      [1, 1, 1, 1, 1, 1, 1],
      [5, 3, 1],
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
      [0, 0, 1],
      [10_000, 1],
    ];
    for (const weights of shapes) {
      for (const total of [1, 99, 100, 1001, 7777, 1_234_567]) {
        expect(sumPaise(splitByShares(p(total), weights))).toBe(total);
      }
    }
  });

  it('stays exact at the maximum amount (no float drift)', () => {
    const shares = splitByShares(MAX_AMOUNT_PAISE, [9999, 1]);
    expect(sumPaise(shares)).toBe(MAX_AMOUNT_PAISE);
    expect(shares.every((share) => Number.isInteger(share))).toBe(true);
  });

  it.each<[string, number[]]>([
    ['no weights', []],
    ['all-zero weights', [0, 0]],
    ['a negative weight', [1, -1]],
    ['a fractional weight', [1.5, 1]],
    ['a weight above the cap', [10_001, 1]],
  ])('rejects %s', (_label, weights) => {
    expect(() => splitByShares(p(1000), weights)).toThrow(MoneyError);
  });
});

describe('splitByPercent()', () => {
  it('splits by whole percentages', () => {
    expect(splitByPercent(p(100_000), [50, 50])).toEqual([50_000, 50_000]);
    expect(splitByPercent(p(100_000), [60, 30, 10])).toEqual([60_000, 30_000, 10_000]);
  });

  it('accepts two decimal places', () => {
    const shares = splitByPercent(p(100_000), [33.34, 33.33, 33.33]);
    expect(shares).toEqual([33_340, 33_330, 33_330]);
    expect(sumPaise(shares)).toBe(100_000);
  });

  it('rejects percentages that do not add up to 100', () => {
    expect(() => splitByPercent(p(100_000), [33.33, 33.33, 33.33])).toThrow(/add up to 100%/);
    expect(() => splitByPercent(p(100_000), [50, 60])).toThrow(/110\.00%/);
  });

  it('rejects more than two decimal places', () => {
    expect(() => splitByPercent(p(100_000), [33.333, 66.667])).toThrow(/2 decimal places/);
  });

  it('rejects negative percentages and empty input', () => {
    expect(() => splitByPercent(p(100_000), [-10, 110])).toThrow(MoneyError);
    expect(() => splitByPercent(p(100_000), [])).toThrow(MoneyError);
  });

  it('always sums to the total', () => {
    for (const total of [1, 7, 100, 999, 123_456, 9_999_999]) {
      expect(sumPaise(splitByPercent(p(total), [33.34, 33.33, 33.33]))).toBe(total);
      expect(sumPaise(splitByPercent(p(total), [12.5, 12.5, 25, 50]))).toBe(total);
    }
  });
});

describe('validateExactSplit()', () => {
  it('passes when the amounts add up', () => {
    expect(validateExactSplit(p(1000), [p(400), p(600)])).toEqual({ ok: true, difference: 0 });
  });

  it('reports what is left to assign', () => {
    expect(validateExactSplit(p(1000), [p(400), p(400)])).toEqual({ ok: false, difference: 200 });
  });

  it('reports a negative difference when over-assigned', () => {
    expect(validateExactSplit(p(1000), [p(900), p(900)])).toEqual({ ok: false, difference: -800 });
  });
});

describe('formatPaise()', () => {
  it('formats with the Indian numbering system', () => {
    expect(formatPaise(p(12_345_600))).toBe('₹1,23,456.00');
    expect(formatPaise(p(100_000_000))).toBe('₹10,00,000.00');
    expect(formatPaise(p(1_000_000_000))).toBe('₹1,00,00,000.00');
    expect(formatPaise(p(1250))).toBe('₹12.50');
    expect(formatPaise(p(5))).toBe('₹0.05');
    expect(formatPaise(ZERO)).toBe('₹0.00');
  });

  it('uses a true minus sign for negatives', () => {
    expect(formatPaise(p(-1250))).toBe('−₹12.50');
  });

  it('drops .00 only for whole rupees when compact', () => {
    expect(formatPaise(p(45_000), { compact: true })).toBe('₹450');
    expect(formatPaise(p(45_050), { compact: true })).toBe('₹450.50');
  });

  it('can omit the symbol, for CSV and inputs', () => {
    expect(formatPaise(p(12_345_600), { withoutSymbol: true })).toBe('1,23,456.00');
    expect(formatPaise(p(45_000), { withoutSymbol: true, compact: true })).toBe('450');
  });

  it('can show an explicit plus sign', () => {
    expect(formatPaise(p(1250), { signed: true })).toBe('+₹12.50');
    expect(formatPaise(ZERO, { signed: true })).toBe('₹0.00');
  });

  it('never emits a non-breaking space', () => {
    expect(formatPaise(p(12_345_600))).not.toMatch(/[\u00a0\u202f]/);
  });
});

describe('formatPaiseForUpi()', () => {
  it('emits bare two-decimal rupees, as the UPI spec requires', () => {
    expect(formatPaiseForUpi(p(123_450))).toBe('1234.50');
    expect(formatPaiseForUpi(p(5))).toBe('0.05');
    expect(formatPaiseForUpi(p(100))).toBe('1.00');
    expect(formatPaiseForUpi(ZERO)).toBe('0.00');
    expect(formatPaiseForUpi(p(12_345_600))).toBe('123456.00');
  });

  it('has no grouping separators, which UPI apps reject', () => {
    expect(formatPaiseForUpi(p(12_345_600))).not.toContain(',');
  });

  it('refuses negative amounts', () => {
    expect(() => formatPaiseForUpi(p(-100))).toThrow(MoneyError);
  });
});

describe('formatPaiseShort()', () => {
  it('uses Indian scale words', () => {
    expect(formatPaiseShort(p(45_000))).toBe('₹450');
    expect(formatPaiseShort(p(450_000))).toBe('₹4.5K');
    expect(formatPaiseShort(p(1_250_000))).toBe('₹12.5K');
    expect(formatPaiseShort(p(12_000_000))).toBe('₹1.2L');
    expect(formatPaiseShort(p(1_000_000_000))).toBe('₹1Cr');
    expect(formatPaiseShort(p(-12_000_000))).toBe('−₹1.2L');
  });
});
