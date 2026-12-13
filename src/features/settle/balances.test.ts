import { describe, expect, it } from 'vitest';
import type { ExpenseRow, ExpenseSplitRow, SettlementRow } from '@/db/types';
import { signedPaise, type Paise } from '@/lib/money';
import {
  assertBalancesSettle,
  computeBalances,
  summarizeForMember,
} from '@/features/settle/balances';

const p = (value: number): Paise => signedPaise(value);

const meta = {
  hlc: '000000000000001:00000:dev',
  field_hlc: {},
  updated_by: 'u1',
  updated_at: '2026-12-13T09:00:00.000Z',
  deleted: 0 as const,
};

const expense = (id: string, paidBy: string, amount: number): ExpenseRow => ({
  id,
  group_id: 'g1',
  description: id,
  amount_paise: p(amount),
  currency: 'INR',
  paid_by_member_id: paidBy,
  split_type: 'equal',
  date: '2026-12-13',
  category: 'food',
  receipt_image: null,
  created_by: 'u1',
  created_at: meta.updated_at,
  ...meta,
});

const split = (expenseId: string, memberId: string, amount: number): ExpenseSplitRow => ({
  id: `${expenseId}-${memberId}`,
  expense_id: expenseId,
  group_id: 'g1',
  member_id: memberId,
  amount_paise: p(amount),
  ...meta,
});

const settlement = (from: string, to: string, amount: number): SettlementRow => ({
  id: `s-${from}-${to}`,
  group_id: 'g1',
  from_member_id: from,
  to_member_id: to,
  amount_paise: p(amount),
  method: 'upi',
  note: null,
  created_at: meta.updated_at,
  created_by: 'u1',
  ...meta,
});

const netOf = (balances: readonly { member_id: string; net_paise: Paise }[], id: string) =>
  balances.find((balance) => balance.member_id === id)?.net_paise;

describe('computeBalances()', () => {
  it('credits the payer and debits each person their share', () => {
    // Asha pays ₹900, split three ways.
    const balances = computeBalances({
      memberIds: ['asha', 'ravi', 'priya'],
      expenses: [expense('e1', 'asha', 90_000)],
      splits: [
        split('e1', 'asha', 30_000),
        split('e1', 'ravi', 30_000),
        split('e1', 'priya', 30_000),
      ],
      settlements: [],
    });

    expect(netOf(balances, 'asha')).toBe(60_000);
    expect(netOf(balances, 'ravi')).toBe(-30_000);
    expect(netOf(balances, 'priya')).toBe(-30_000);
  });

  it('reports what each person paid and shared, not just the net', () => {
    const balances = computeBalances({
      memberIds: ['asha', 'ravi'],
      expenses: [expense('e1', 'asha', 50_000)],
      splits: [split('e1', 'asha', 25_000), split('e1', 'ravi', 25_000)],
      settlements: [],
    });

    expect(balances[0]).toMatchObject({ paid_paise: 50_000, share_paise: 25_000 });
    expect(balances[1]).toMatchObject({ paid_paise: 0, share_paise: 25_000 });
  });

  it('includes members with no activity at zero', () => {
    const balances = computeBalances({
      memberIds: ['asha', 'ravi', 'newcomer'],
      expenses: [expense('e1', 'asha', 20_000)],
      splits: [split('e1', 'asha', 10_000), split('e1', 'ravi', 10_000)],
      settlements: [],
    });
    expect(netOf(balances, 'newcomer')).toBe(0);
    expect(balances).toHaveLength(3);
  });

  it('clears the debt when a settlement is recorded', () => {
    const base = {
      memberIds: ['asha', 'ravi'],
      expenses: [expense('e1', 'asha', 50_000)],
      splits: [split('e1', 'asha', 25_000), split('e1', 'ravi', 25_000)],
    };

    const before = computeBalances({ ...base, settlements: [] });
    expect(netOf(before, 'ravi')).toBe(-25_000);

    const after = computeBalances({
      ...base,
      settlements: [settlement('ravi', 'asha', 25_000)],
    });
    expect(netOf(after, 'ravi')).toBe(0);
    expect(netOf(after, 'asha')).toBe(0);
  });

  it('handles a partial settlement', () => {
    const balances = computeBalances({
      memberIds: ['asha', 'ravi'],
      expenses: [expense('e1', 'asha', 50_000)],
      splits: [split('e1', 'asha', 25_000), split('e1', 'ravi', 25_000)],
      settlements: [settlement('ravi', 'asha', 10_000)],
    });
    expect(netOf(balances, 'ravi')).toBe(-15_000);
    expect(netOf(balances, 'asha')).toBe(15_000);
  });

  it('can overshoot into the other direction if someone overpays', () => {
    const balances = computeBalances({
      memberIds: ['asha', 'ravi'],
      expenses: [expense('e1', 'asha', 50_000)],
      splits: [split('e1', 'asha', 25_000), split('e1', 'ravi', 25_000)],
      settlements: [settlement('ravi', 'asha', 40_000)],
    });
    expect(netOf(balances, 'ravi')).toBe(15_000);
    expect(netOf(balances, 'asha')).toBe(-15_000);
  });

  it('ignores tombstoned expenses, splits and settlements', () => {
    const balances = computeBalances({
      memberIds: ['asha', 'ravi'],
      expenses: [{ ...expense('e1', 'asha', 50_000), deleted: 1 }],
      splits: [
        { ...split('e1', 'asha', 25_000), deleted: 1 },
        { ...split('e1', 'ravi', 25_000), deleted: 1 },
      ],
      settlements: [{ ...settlement('ravi', 'asha', 10_000), deleted: 1 }],
    });
    expect(balances.every((balance) => balance.net_paise === 0)).toBe(true);
  });

  it('always sums to zero, however tangled the group', () => {
    const balances = computeBalances({
      memberIds: ['a', 'b', 'c', 'd'],
      expenses: [expense('e1', 'a', 100_001), expense('e2', 'b', 33_333), expense('e3', 'c', 7)],
      splits: [
        // 100001 split 4 ways: 25001 + 25000 * 3
        split('e1', 'a', 25_001),
        split('e1', 'b', 25_000),
        split('e1', 'c', 25_000),
        split('e1', 'd', 25_000),
        // 33333 split 3 ways: 11111 each
        split('e2', 'a', 11_111),
        split('e2', 'b', 11_111),
        split('e2', 'c', 11_111),
        // 7 paise split 2 ways: 4 + 3
        split('e3', 'c', 4),
        split('e3', 'd', 3),
      ],
      settlements: [settlement('d', 'a', 5000)],
    });

    expect(() => {
      assertBalancesSettle(balances);
    }).not.toThrow();
  });

  it('throws when the books do not reconcile', () => {
    // Splits that do not add up to the expense: impossible through the
    // repository, so reaching this means corrupted data.
    const balances = computeBalances({
      memberIds: ['asha', 'ravi'],
      expenses: [expense('e1', 'asha', 50_000)],
      splits: [split('e1', 'asha', 10_000), split('e1', 'ravi', 10_000)],
      settlements: [],
    });
    expect(() => {
      assertBalancesSettle(balances);
    }).toThrow(/do not sum to zero/);
  });
});

describe('summarizeForMember()', () => {
  it('keeps "owed to you" and "you owe" separate', () => {
    const summary = summarizeForMember(
      [
        { member_id: 'me-in-goa', net_paise: p(200_000), paid_paise: p(0), share_paise: p(0) },
        { member_id: 'me-in-flat', net_paise: p(-180_000), paid_paise: p(0), share_paise: p(0) },
        { member_id: 'someone-else', net_paise: p(50_000), paid_paise: p(0), share_paise: p(0) },
      ],
      ['me-in-goa', 'me-in-flat'],
    );

    // Collapsing these to a net ₹200 would hide that someone still needs paying.
    expect(summary).toEqual({ owed_to_you: 200_000, you_owe: 180_000, net: 20_000 });
  });

  it('is all zeros when the member has no balances', () => {
    expect(summarizeForMember([], ['me'])).toEqual({ owed_to_you: 0, you_owe: 0, net: 0 });
  });
});
