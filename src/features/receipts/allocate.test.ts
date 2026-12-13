import { describe, expect, it } from 'vitest';
import {
  allocateItems,
  assignAllTo,
  itemsTotal,
  memberShare,
  toggleAssignment,
  type AssignableItem,
} from '@/features/receipts/allocate';
import { paise, signedPaise, type Paise } from '@/lib/money';

const p = (value: number): Paise => signedPaise(value);

const item = (id: string, amount: number, memberIds: string[] = []): AssignableItem => ({
  id,
  name: id,
  amount: paise(amount),
  memberIds,
});

/** Every allocation must add up to the bill, exactly. */
function sumOf(splits: readonly { amount_paise: Paise }[]): number {
  return splits.reduce((sum, split) => sum + split.amount_paise, 0);
}

describe('allocateItems() — the basics', () => {
  it('charges an item to the one person who had it', () => {
    const result = allocateItems({
      items: [item('dosa', 12_000, ['asha']), item('thali', 30_000, ['ravi'])],
      total: paise(42_000),
      memberIds: ['asha', 'ravi'],
    });

    expect(result.valid).toBe(true);
    expect(memberShare(result, 'asha')).toBe(p(12_000));
    expect(memberShare(result, 'ravi')).toBe(p(30_000));
  });

  it('divides a shared item equally', () => {
    const result = allocateItems({
      items: [item('platter', 30_000, ['asha', 'ravi', 'dev'])],
      total: paise(30_000),
      memberIds: ['asha', 'ravi', 'dev'],
    });

    expect(result.splits.map((s) => s.amount_paise)).toEqual([p(10_000), p(10_000), p(10_000)]);
  });

  it('includes a member who ordered nothing, at zero', () => {
    // They were at the table. Recording them at zero is what makes the
    // expense say "and these people owed nothing" rather than omitting them.
    const result = allocateItems({
      items: [item('dosa', 12_000, ['asha'])],
      total: paise(12_000),
      memberIds: ['asha', 'ravi'],
    });

    expect(memberShare(result, 'ravi')).toBe(p(0));
    expect(result.splits).toHaveLength(2);
  });

  it('refuses to split while an item is unclaimed', () => {
    const result = allocateItems({
      items: [item('dosa', 12_000, ['asha']), item('mystery', 5_000)],
      total: paise(17_000),
      memberIds: ['asha', 'ravi'],
    });

    expect(result.valid).toBe(false);
    expect(result.error).toBe('Assign 1 item to someone');
    expect(result.unassigned.map((i) => i.id)).toEqual(['mystery']);
  });

  it('pluralises the count of unclaimed items', () => {
    const result = allocateItems({
      items: [item('a', 100), item('b', 100)],
      total: paise(200),
      memberIds: ['asha'],
    });
    expect(result.error).toBe('Assign 2 items to someone');
  });

  it('refuses when the group has nobody in it', () => {
    const result = allocateItems({ items: [item('dosa', 100)], total: paise(100), memberIds: [] });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Add someone to the group');
  });
});

describe('tax and service charge', () => {
  it('splits tax in proportion to what each person ordered', () => {
    // ₹100 and ₹300 of food, ₹40 of tax: ₹10 and ₹30, not ₹20 each.
    // Splitting tax equally would move money from the light eater to the
    // heavy one, which is the unfairness itemising exists to remove.
    const result = allocateItems({
      items: [item('dosa', 10_000, ['asha']), item('thali', 30_000, ['ravi'])],
      total: paise(44_000),
      memberIds: ['asha', 'ravi'],
    });

    expect(memberShare(result, 'asha')).toBe(p(11_000));
    expect(memberShare(result, 'ravi')).toBe(p(33_000));
  });

  it('spreads a discount the same way, as a reduction', () => {
    const result = allocateItems({
      items: [item('dosa', 10_000, ['asha']), item('thali', 30_000, ['ravi'])],
      total: paise(36_000),
      memberIds: ['asha', 'ravi'],
    });

    expect(memberShare(result, 'asha')).toBe(p(9_000));
    expect(memberShare(result, 'ravi')).toBe(p(27_000));
    expect(result.valid).toBe(true);
  });

  it('absorbs the rounding on a printed total', () => {
    // Restaurants round the payable amount; the split must cover what was
    // charged, not what the arithmetic says.
    const result = allocateItems({
      items: [item('dosa', 10_033, ['asha']), item('idli', 5_017, ['ravi'])],
      total: paise(15_100),
      memberIds: ['asha', 'ravi'],
    });

    expect(result.valid).toBe(true);
    expect(sumOf(result.splits)).toBe(15_100);
  });

  it('splits the extra evenly when nobody ordered anything priced', () => {
    // Proportion is undefined against all-zero weights; an even split is the
    // only defensible answer, and it must still add up.
    const result = allocateItems({
      items: [item('free', 0, ['asha', 'ravi'])],
      total: paise(300),
      memberIds: ['asha', 'ravi'],
    });

    expect(sumOf(result.splits)).toBe(300);
    expect(result.splits.map((s) => s.amount_paise)).toEqual([p(150), p(150)]);
  });
});

describe('the sum invariant', () => {
  it('holds when an item divides unevenly', () => {
    const result = allocateItems({
      items: [item('chai', 1_000, ['a', 'b', 'c'])],
      total: paise(1_000),
      memberIds: ['a', 'b', 'c'],
    });

    expect(sumOf(result.splits)).toBe(1_000);
    // 333 + 333 + 334 — the leftover paisa goes to the earliest member.
    expect(result.splits.map((s) => s.amount_paise)).toEqual([p(334), p(333), p(333)]);
  });

  it('holds when the tax divides unevenly', () => {
    const result = allocateItems({
      items: [item('a', 100, ['x']), item('b', 100, ['y']), item('c', 100, ['z'])],
      total: paise(301),
      memberIds: ['x', 'y', 'z'],
    });
    expect(sumOf(result.splits)).toBe(301);
  });

  it('holds across many awkward amounts', () => {
    for (let total = 1; total <= 400; total += 7) {
      const result = allocateItems({
        items: [item('a', 97, ['x', 'y']), item('b', 13, ['z'])],
        total: paise(total + 110),
        memberIds: ['x', 'y', 'z'],
      });
      expect(sumOf(result.splits)).toBe(total + 110);
    }
  });

  it('holds for a large bill, where float arithmetic would drift', () => {
    // The weights here are rupee amounts in paise, so the proportional step
    // multiplies numbers well past 2^53. This is the case that forced BigInt.
    const result = allocateItems({
      items: [
        item('venue', 5_000_000_00, ['a']),
        item('catering', 3_000_000_00, ['b']),
        item('decor', 1_111_111_11, ['c']),
      ],
      total: paise(9_111_111_11 + 1_639_999_99),
      memberIds: ['a', 'b', 'c'],
    });

    expect(result.valid).toBe(true);
    expect(sumOf(result.splits)).toBe(9_111_111_11 + 1_639_999_99);
  });

  it('never loses a paisa, whoever shares what', () => {
    const members = ['a', 'b', 'c', 'd'];
    const combos: string[][] = [
      ['a'],
      ['a', 'b'],
      ['b', 'c', 'd'],
      members,
      ['c'],
      ['a', 'd'],
      ['a', 'b', 'c'],
    ];

    combos.forEach((assigned, index) => {
      const result = allocateItems({
        items: [item(`i${String(index)}`, 777 + index * 13, assigned)],
        total: paise(777 + index * 13 + 101),
        memberIds: members,
      });
      expect(sumOf(result.splits)).toBe(777 + index * 13 + 101);
    });
  });
});

describe('members who left the group', () => {
  it('ignores an assignment to someone no longer in the group', () => {
    // Dropping the stale name is right; charging it to the group would make
    // the split not add up to the expense.
    const result = allocateItems({
      items: [item('dosa', 12_000, ['asha', 'gone'])],
      total: paise(12_000),
      memberIds: ['asha'],
    });

    expect(result.valid).toBe(true);
    expect(memberShare(result, 'asha')).toBe(p(12_000));
    expect(sumOf(result.splits)).toBe(12_000);
  });

  it('treats an item assigned only to a departed member as unclaimed', () => {
    const result = allocateItems({
      items: [item('dosa', 12_000, ['gone'])],
      total: paise(12_000),
      memberIds: ['asha'],
    });

    // The item is not *unassigned* in the data, but nobody present owns it,
    // so its cost lands on the group as unaccounted extra rather than
    // vanishing — and the total is still covered.
    expect(sumOf(result.splits)).toBe(12_000);
  });
});

describe('assignment helpers', () => {
  const items = [item('a', 100), item('b', 200)];

  it('assigns everything to everyone, the usual shared-meal starting point', () => {
    const assigned = assignAllTo(items, ['x', 'y']);
    expect(assigned.every((i) => i.memberIds.length === 2)).toBe(true);
  });

  it('adds a member to one item without touching the others', () => {
    const next = toggleAssignment(items, 'a', 'x');
    expect(next[0]?.memberIds).toEqual(['x']);
    expect(next[1]?.memberIds).toEqual([]);
  });

  it('removes a member who was already assigned', () => {
    const next = toggleAssignment(toggleAssignment(items, 'a', 'x'), 'a', 'x');
    expect(next[0]?.memberIds).toEqual([]);
  });

  it('does not mutate the input', () => {
    const before = JSON.stringify(items);
    toggleAssignment(items, 'a', 'x');
    expect(JSON.stringify(items)).toBe(before);
  });

  it('totals the items', () => {
    expect(itemsTotal(items)).toBe(p(300));
  });
});
