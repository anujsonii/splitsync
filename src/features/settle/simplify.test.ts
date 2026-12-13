import { describe, expect, it } from 'vitest';
import { signedPaise, type Paise } from '@/lib/money';
import type { MemberBalance } from '@/features/settle/balances';
import { simplifyDebts, transfersForMember, type Transfer } from '@/features/settle/simplify';

const p = (value: number): Paise => signedPaise(value);

/** Balances from a terse `{ member: net }` map. */
const balances = (nets: Record<string, number>): MemberBalance[] =>
  Object.entries(nets).map(([member_id, net]) => ({
    member_id,
    net_paise: p(net),
    paid_paise: p(0),
    share_paise: p(0),
  }));

/** Apply transfers to the starting balances; everyone should end at zero. */
function applyTransfers(nets: Record<string, number>, transfers: readonly Transfer[]) {
  const result = { ...nets };
  for (const transfer of transfers) {
    result[transfer.from_member_id] =
      (result[transfer.from_member_id] ?? 0) + transfer.amount_paise;
    result[transfer.to_member_id] = (result[transfer.to_member_id] ?? 0) - transfer.amount_paise;
  }
  return result;
}

const allZero = (nets: Record<string, number>) => Object.values(nets).every((value) => value === 0);

describe('simplifyDebts()', () => {
  it('settles the simplest case with one payment', () => {
    const transfers = simplifyDebts(balances({ asha: 50_000, ravi: -50_000 }));
    expect(transfers).toEqual([
      { from_member_id: 'ravi', to_member_id: 'asha', amount_paise: 50_000 },
    ]);
  });

  it('returns nothing when everyone is square', () => {
    expect(simplifyDebts(balances({ asha: 0, ravi: 0, priya: 0 }))).toEqual([]);
    expect(simplifyDebts([])).toEqual([]);
  });

  it('collapses a circular debt that would otherwise take three payments', () => {
    // Asha owes Ravi ₹100, Ravi owes Priya ₹100, Priya owes Asha ₹100.
    // Net positions are all zero, so nobody needs to pay anything at all.
    expect(simplifyDebts(balances({ asha: 0, ravi: 0, priya: 0 }))).toEqual([]);
  });

  it('nets a chain down to a single payment', () => {
    // Asha is owed ₹100; Ravi owes ₹100; Priya is square but was in the middle.
    const transfers = simplifyDebts(balances({ asha: 10_000, ravi: -10_000, priya: 0 }));
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({ from_member_id: 'ravi', to_member_id: 'asha' });
  });

  it('splits one debtor across several creditors', () => {
    const nets = { asha: 30_000, ravi: 20_000, priya: -50_000 };
    const transfers = simplifyDebts(balances(nets));

    expect(transfers).toHaveLength(2);
    expect(transfers.every((transfer) => transfer.from_member_id === 'priya')).toBe(true);
    expect(allZero(applyTransfers(nets, transfers))).toBe(true);
  });

  it('pairs the largest debtor with the largest creditor first', () => {
    const transfers = simplifyDebts(
      balances({
        big_creditor: 100_000,
        small_creditor: 10_000,
        big_debtor: -90_000,
        small_debtor: -20_000,
      }),
    );
    expect(transfers[0]).toMatchObject({
      from_member_id: 'big_debtor',
      to_member_id: 'big_creditor',
      amount_paise: 90_000,
    });
  });

  it('never needs more than n-1 transfers', () => {
    const nets = { a: 70_000, b: 20_000, c: 10_000, d: -40_000, e: -35_000, f: -25_000 };
    const transfers = simplifyDebts(balances(nets));

    expect(transfers.length).toBeLessThanOrEqual(Object.keys(nets).length - 1);
    expect(allZero(applyTransfers(nets, transfers))).toBe(true);
  });

  it('clears every balance, across many shapes', () => {
    const scenarios: Record<string, number>[] = [
      { a: 1, b: -1 },
      { a: 100_000, b: -50_000, c: -50_000 },
      { a: 33_334, b: 33_333, c: -66_667 },
      { a: 1, b: 1, c: 1, d: -3 },
      { a: 999_999, b: -333_333, c: -333_333, d: -333_333 },
      { a: 0, b: 0, c: 5000, d: -5000 },
      { a: 12_345, b: -1, c: -2, d: -3, e: -12_339 },
    ];

    for (const nets of scenarios) {
      const transfers = simplifyDebts(balances(nets));
      expect(allZero(applyTransfers(nets, transfers))).toBe(true);
      // No payment may exceed what the payer actually owes.
      for (const transfer of transfers) {
        expect(transfer.amount_paise).toBeGreaterThan(0);
        expect(transfer.amount_paise).toBeLessThanOrEqual(-(nets[transfer.from_member_id] ?? 0));
      }
    }
  });

  it('conserves money exactly — no paisa invented or lost', () => {
    const nets = { a: 70_001, b: 29_999, c: -100_000 };
    const transfers = simplifyDebts(balances(nets));
    const moved = transfers.reduce((sum, transfer) => sum + transfer.amount_paise, 0);
    expect(moved).toBe(100_000);
  });

  it('is deterministic, so every device suggests the same payments', () => {
    const nets = { asha: 50_000, ravi: 50_000, priya: -50_000, vikram: -50_000 };
    const first = simplifyDebts(balances(nets));
    const second = simplifyDebts(balances(nets));
    expect(first).toEqual(second);
  });

  it('breaks ties by member id, not by input order', () => {
    // Same balances, different order in: the result must be identical.
    const ordered = simplifyDebts(balances({ aaa: 10_000, bbb: 10_000, zzz: -20_000 }));
    const shuffled = simplifyDebts(balances({ zzz: -20_000, bbb: 10_000, aaa: 10_000 }));
    expect(ordered).toEqual(shuffled);
    expect(ordered[0]?.to_member_id).toBe('aaa');
  });

  it('handles a single paisa of rounding residue', () => {
    const nets = { a: 1, b: 0, c: -1 };
    const transfers = simplifyDebts(balances(nets));
    expect(transfers).toEqual([{ from_member_id: 'c', to_member_id: 'a', amount_paise: 1 }]);
  });

  it('scales to a large group without losing the invariant', () => {
    const nets: Record<string, number> = {};
    for (let i = 0; i < 40; i += 1) {
      // Alternating creditors and debtors that sum to zero overall.
      nets[`m${String(i).padStart(2, '0')}`] = i % 2 === 0 ? (i + 1) * 100 : -(i + 1) * 100;
    }
    const total = Object.values(nets).reduce((sum, value) => sum + value, 0);
    nets.balancer = -total;

    const transfers = simplifyDebts(balances(nets));
    expect(allZero(applyTransfers(nets, transfers))).toBe(true);
    expect(transfers.length).toBeLessThanOrEqual(Object.keys(nets).length - 1);
  });
});

describe('transfersForMember()', () => {
  const transfers: Transfer[] = [
    { from_member_id: 'ravi', to_member_id: 'asha', amount_paise: p(10_000) },
    { from_member_id: 'asha', to_member_id: 'priya', amount_paise: p(5000) },
    { from_member_id: 'vikram', to_member_id: 'priya', amount_paise: p(2000) },
  ];

  it('splits a person’s payments from their receipts', () => {
    const { toPay, toReceive } = transfersForMember(transfers, 'asha');
    expect(toPay).toHaveLength(1);
    expect(toPay[0]?.to_member_id).toBe('priya');
    expect(toReceive).toHaveLength(1);
    expect(toReceive[0]?.from_member_id).toBe('ravi');
  });

  it('returns empty lists for someone not involved', () => {
    expect(transfersForMember(transfers, 'nobody')).toEqual({ toPay: [], toReceive: [] });
  });
});
