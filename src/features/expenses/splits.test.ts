import { describe, expect, it } from 'vitest';
import { signedPaise, sumPaise, type Paise } from '@/lib/money';
import { computeSplits, suggestSplitValues, type SplitParticipant } from './splits';

const p = (value: number): Paise => signedPaise(value);

/** Three members, all included, with the given raw input values. */
const people = (...values: readonly string[]): SplitParticipant[] =>
  values.map((value, index) => ({ memberId: `m${String(index + 1)}`, included: true, value }));

const amounts = (result: { splits: readonly { amount_paise: Paise }[] }): number[] =>
  result.splits.map((split) => split.amount_paise);

describe('computeSplits — guards', () => {
  it('requires at least one participant', () => {
    const result = computeSplits({
      total: p(10_000),
      splitType: 'equal',
      participants: [{ memberId: 'm1', included: false, value: '' }],
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/at least one person/);
  });

  it('asks for an amount before splitting anything', () => {
    const result = computeSplits({
      total: p(0),
      splitType: 'equal',
      participants: people('', ''),
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/amount first/);
  });
});

describe('computeSplits — equal', () => {
  it('divides evenly and ignores the input values', () => {
    const result = computeSplits({
      total: p(90_000),
      splitType: 'equal',
      participants: people('ignored', 'ignored', 'ignored'),
    });
    expect(result.valid).toBe(true);
    expect(amounts(result)).toEqual([30_000, 30_000, 30_000]);
  });

  it('gives the leftover paise to the first member', () => {
    const result = computeSplits({
      total: p(1000),
      splitType: 'equal',
      participants: people('', '', ''),
    });
    expect(amounts(result)).toEqual([334, 333, 333]);
    expect(sumPaise(result.splits.map((s) => s.amount_paise))).toBe(1000);
  });

  it('only splits between included members', () => {
    const participants: SplitParticipant[] = [
      { memberId: 'm1', included: true, value: '' },
      { memberId: 'm2', included: false, value: '' },
      { memberId: 'm3', included: true, value: '' },
    ];
    const result = computeSplits({ total: p(10_000), splitType: 'equal', participants });
    expect(result.splits).toEqual([
      { member_id: 'm1', amount_paise: 5000 },
      { member_id: 'm3', amount_paise: 5000 },
    ]);
  });
});

describe('computeSplits — exact', () => {
  it('accepts shares that add up', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'exact',
      participants: people('400', '600'),
    });
    expect(result.valid).toBe(true);
    expect(amounts(result)).toEqual([40_000, 60_000]);
    expect(result.remaining).toBe(0);
  });

  it('reports how much is left to assign', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'exact',
      participants: people('400', '400'),
    });
    expect(result.valid).toBe(false);
    expect(result.remaining).toBe(20_000);
    expect(result.error).toMatch(/add up/);
  });

  it('reports over-assignment as a negative remainder', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'exact',
      participants: people('900', '900'),
    });
    expect(result.remaining).toBe(-80_000);
  });

  it('treats a blank input as zero so a half-filled form still shows totals', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'exact',
      participants: people('1000', ''),
    });
    expect(amounts(result)).toEqual([100_000, 0]);
    expect(result.valid).toBe(true);
  });

  it('surfaces the money parser’s message for bad input', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'exact',
      participants: people('12.345', '0'),
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/2 decimal places/);
  });

  it('handles itemized exactly like exact', () => {
    const exact = computeSplits({
      total: p(100_000),
      splitType: 'exact',
      participants: people('400', '600'),
    });
    const itemized = computeSplits({
      total: p(100_000),
      splitType: 'itemized',
      participants: people('400', '600'),
    });
    expect(itemized).toEqual(exact);
  });
});

describe('computeSplits — percent', () => {
  it('accepts percentages adding to 100', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: people('50', '30', '20'),
    });
    expect(result.valid).toBe(true);
    expect(amounts(result)).toEqual([50_000, 30_000, 20_000]);
  });

  it('accepts two decimal places and still sums exactly', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: people('33.34', '33.33', '33.33'),
    });
    expect(result.valid).toBe(true);
    expect(sumPaise(result.splits.map((s) => s.amount_paise))).toBe(100_000);
  });

  it('says how much percentage is missing, in both percent and rupees', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: people('30', '30'),
    });
    expect(result.valid).toBe(false);
    expect(result.error).toBe('40.00% left to assign');
    expect(result.remaining).toBe(40_000);
  });

  it('says when the percentages go over 100', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: people('60', '60'),
    });
    expect(result.error).toBe('That is 20.00% over 100%');
    expect(result.remaining).toBe(-20_000);
  });

  it('rejects more than two decimal places', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: people('33.333', '66.667'),
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/2 decimal places/);
  });

  it('accepts a trailing percent sign, because people type it', () => {
    const result = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: people('50%', '50%'),
    });
    expect(result.valid).toBe(true);
  });
});

describe('computeSplits — shares', () => {
  it('splits in proportion', () => {
    const result = computeSplits({
      total: p(60_000),
      splitType: 'shares',
      participants: people('1', '2', '3'),
    });
    expect(amounts(result)).toEqual([10_000, 20_000, 30_000]);
  });

  it('lets a zero share exclude someone without unchecking them', () => {
    const result = computeSplits({
      total: p(60_000),
      splitType: 'shares',
      participants: people('0', '1', '1'),
    });
    expect(amounts(result)).toEqual([0, 30_000, 30_000]);
  });

  it('requires at least one non-zero share', () => {
    const result = computeSplits({
      total: p(60_000),
      splitType: 'shares',
      participants: people('0', '0'),
    });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/at least one person a share/);
  });

  it('rejects fractional and oversized shares', () => {
    expect(
      computeSplits({ total: p(60_000), splitType: 'shares', participants: people('1.5', '1') })
        .valid,
    ).toBe(false);
    expect(
      computeSplits({ total: p(60_000), splitType: 'shares', participants: people('10001', '1') })
        .valid,
    ).toBe(false);
  });
});

describe('the invariant every split type must hold', () => {
  it('always produces shares summing to the total when valid', () => {
    const totals = [1, 7, 99, 100, 1001, 123_457, 9_999_999];
    const cases: { type: Parameters<typeof computeSplits>[0]['splitType']; values: string[] }[] = [
      { type: 'equal', values: ['', '', ''] },
      { type: 'percent', values: ['33.34', '33.33', '33.33'] },
      { type: 'shares', values: ['1', '2', '4'] },
    ];
    for (const total of totals) {
      for (const { type, values } of cases) {
        const result = computeSplits({
          total: p(total),
          splitType: type,
          participants: people(...values),
        });
        expect(result.valid).toBe(true);
        expect(sumPaise(result.splits.map((s) => s.amount_paise))).toBe(total);
      }
    }
  });
});

describe('suggestSplitValues()', () => {
  it('clears the values for an equal split', () => {
    const suggested = suggestSplitValues('equal', p(10_000), people('50', '50'));
    expect(suggested.map((s) => s.value)).toEqual(['', '']);
  });

  it('pre-fills exact amounts that already add up', () => {
    const suggested = suggestSplitValues('exact', p(1000), people('', '', ''));
    expect(suggested.map((s) => s.value)).toEqual(['3.34', '3.33', '3.33']);
    const result = computeSplits({
      total: p(1000),
      splitType: 'exact',
      participants: suggested,
    });
    expect(result.valid).toBe(true);
  });

  it('pre-fills percentages that total exactly 100', () => {
    const suggested = suggestSplitValues('percent', p(10_000), people('', '', ''));
    expect(suggested.map((s) => s.value)).toEqual(['33.34', '33.33', '33.33']);
    expect(
      computeSplits({ total: p(10_000), splitType: 'percent', participants: suggested }).valid,
    ).toBe(true);
  });

  it('gives everyone one share', () => {
    const suggested = suggestSplitValues('shares', p(10_000), people('', ''));
    expect(suggested.map((s) => s.value)).toEqual(['1', '1']);
  });

  it('leaves excluded members blank', () => {
    const participants: SplitParticipant[] = [
      { memberId: 'm1', included: true, value: '' },
      { memberId: 'm2', included: false, value: '99' },
    ];
    expect(suggestSplitValues('shares', p(10_000), participants).map((s) => s.value)).toEqual([
      '1',
      '',
    ]);
  });
});
