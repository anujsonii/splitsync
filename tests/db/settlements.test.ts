import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from '../helpers/database';
import { createGroup } from '@/db/repositories/groups';
import { addMember } from '@/db/repositories/members';
import { createExpense } from '@/db/repositories/expenses';
import {
  SettlementValidationError,
  deleteSettlement,
  recordSettlement,
} from '@/db/repositories/settlements';
import { updateProfile } from '@/db/repositories/profile';
import { listExpenses, listMembers, listSettlements, listSplitsForGroup } from '@/db/queries';
import { computeBalances, assertBalancesSettle } from '@/features/settle/balances';
import { simplifyDebts } from '@/features/settle/simplify';
import { computeSplits } from '@/features/expenses/splits';
import { signedPaise, type Paise } from '@/lib/money';

const p = (value: number): Paise => signedPaise(value);

let harness: TestHarness;

beforeEach(async () => {
  harness = await createTestHarness();
});

afterEach(async () => {
  await harness.close();
});

async function seedGroup() {
  const { ctx } = harness;
  const { group, creatorMember } = await createGroup(ctx, { name: 'Goa trip', emoji: '🏖️' });
  harness.advance(1000);
  const asha = await addMember(ctx, group.id, { kind: 'guest', name: 'Asha' });
  harness.advance(1000);
  const ravi = await addMember(ctx, group.id, { kind: 'guest', name: 'Ravi' });
  return { group, creatorMember, asha, ravi };
}

/** Read everything back and compute the live ledger, as the UI does. */
async function ledgerFor(groupId: string) {
  const [members, expenses, splits, settlements] = await Promise.all([
    listMembers(groupId, harness.db),
    listExpenses(groupId, harness.db),
    listSplitsForGroup(groupId, harness.db),
    listSettlements(groupId, harness.db),
  ]);
  const balances = computeBalances({
    memberIds: members.map((member) => member.id),
    expenses,
    splits,
    settlements,
  });
  assertBalancesSettle(balances);
  return { balances, transfers: simplifyDebts(balances) };
}

const netOf = (balances: Awaited<ReturnType<typeof ledgerFor>>['balances'], id: string) =>
  balances.find((balance) => balance.member_id === id)?.net_paise;

describe('settling up, end to end through the database', () => {
  it('turns a real expense into balances and a settlement plan', async () => {
    const { group, creatorMember, asha, ravi } = await seedGroup();
    const ids = [creatorMember.id, asha.id, ravi.id];

    // The creator pays ₹900 for dinner, split three ways.
    await createExpense(harness.ctx, group.id, {
      form: {
        description: 'Dinner',
        amount: '900',
        paid_by_member_id: creatorMember.id,
        split_type: 'equal',
        category: 'food',
        date: '2026-12-13',
      },
      splits: computeSplits({
        total: p(90_000),
        splitType: 'equal',
        participants: ids.map((memberId) => ({ memberId, included: true, value: '' })),
      }).splits,
    });

    const { balances, transfers } = await ledgerFor(group.id);
    expect(netOf(balances, creatorMember.id)).toBe(60_000);
    expect(netOf(balances, asha.id)).toBe(-30_000);

    // Two payments clear it: both guests pay the creator.
    expect(transfers).toHaveLength(2);
    expect(transfers.every((transfer) => transfer.to_member_id === creatorMember.id)).toBe(true);
  });

  it('clears the plan once the settlements are recorded', async () => {
    const { group, creatorMember, asha, ravi } = await seedGroup();
    const ids = [creatorMember.id, asha.id, ravi.id];

    await createExpense(harness.ctx, group.id, {
      form: {
        description: 'Dinner',
        amount: '900',
        paid_by_member_id: creatorMember.id,
        split_type: 'equal',
        category: 'food',
        date: '2026-12-13',
      },
      splits: computeSplits({
        total: p(90_000),
        splitType: 'equal',
        participants: ids.map((memberId) => ({ memberId, included: true, value: '' })),
      }).splits,
    });

    const { transfers } = await ledgerFor(group.id);
    for (const transfer of transfers) {
      harness.advance(100);
      await recordSettlement(harness.ctx, group.id, {
        from_member_id: transfer.from_member_id,
        to_member_id: transfer.to_member_id,
        amount_paise: transfer.amount_paise,
        method: 'upi',
      });
    }

    const after = await ledgerFor(group.id);
    expect(after.transfers).toEqual([]);
    expect(after.balances.every((balance) => balance.net_paise === 0)).toBe(true);
  });

  it('brings the debt back when a settlement is undone', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    await createExpense(harness.ctx, group.id, {
      form: {
        description: 'Cab',
        amount: '500',
        paid_by_member_id: creatorMember.id,
        split_type: 'equal',
        category: 'travel',
        date: '2026-12-13',
      },
      splits: computeSplits({
        total: p(50_000),
        splitType: 'equal',
        participants: [creatorMember.id, asha.id].map((memberId) => ({
          memberId,
          included: true,
          value: '',
        })),
      }).splits,
    });

    const settlement = await recordSettlement(harness.ctx, group.id, {
      from_member_id: asha.id,
      to_member_id: creatorMember.id,
      amount_paise: p(25_000),
      method: 'cash',
    });
    expect(netOf((await ledgerFor(group.id)).balances, asha.id)).toBe(0);

    harness.advance(100);
    await deleteSettlement(harness.ctx, settlement.id);

    expect(netOf((await ledgerFor(group.id)).balances, asha.id)).toBe(-25_000);
  });

  it('records a partial payment correctly', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    await createExpense(harness.ctx, group.id, {
      form: {
        description: 'Hotel',
        amount: '2000',
        paid_by_member_id: creatorMember.id,
        split_type: 'equal',
        category: 'travel',
        date: '2026-12-13',
      },
      splits: computeSplits({
        total: p(200_000),
        splitType: 'equal',
        participants: [creatorMember.id, asha.id].map((memberId) => ({
          memberId,
          included: true,
          value: '',
        })),
      }).splits,
    });

    await recordSettlement(harness.ctx, group.id, {
      from_member_id: asha.id,
      to_member_id: creatorMember.id,
      amount_paise: p(40_000),
      method: 'upi',
    });

    const { balances, transfers } = await ledgerFor(group.id);
    expect(netOf(balances, asha.id)).toBe(-60_000);
    expect(transfers).toEqual([
      { from_member_id: asha.id, to_member_id: creatorMember.id, amount_paise: 60_000 },
    ]);
  });

  it('rejects nonsense settlements', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    const other = await createGroup(harness.ctx, { name: 'Flat 302', emoji: '🏠' });

    await expect(
      recordSettlement(harness.ctx, group.id, {
        from_member_id: asha.id,
        to_member_id: asha.id,
        amount_paise: p(1000),
        method: 'cash',
      }),
    ).rejects.toThrow(/with themselves/);

    await expect(
      recordSettlement(harness.ctx, group.id, {
        from_member_id: asha.id,
        to_member_id: creatorMember.id,
        amount_paise: p(0),
        method: 'cash',
      }),
    ).rejects.toThrow(/greater than/);

    // A member of a different group must not be settleable here, or the
    // balances would stop summing to zero.
    await expect(
      recordSettlement(harness.ctx, group.id, {
        from_member_id: asha.id,
        to_member_id: other.creatorMember.id,
        amount_paise: p(1000),
        method: 'cash',
      }),
    ).rejects.toThrow(SettlementValidationError);

    expect(await listSettlements(group.id, harness.db)).toEqual([]);
  });

  it('queues settlements for sync like every other write', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    await recordSettlement(harness.ctx, group.id, {
      from_member_id: asha.id,
      to_member_id: creatorMember.id,
      amount_paise: p(1000),
      method: 'upi',
    });

    const queued = await harness.db.outbox.where({ table: 'settlements' }).toArray();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.changed_fields).toMatchObject({ amount_paise: 1000, method: 'upi' });
  });
});

describe('profile', () => {
  it('stores a UPI ID so the person becomes payable', async () => {
    await updateProfile(harness.ctx, { name: 'Asha', email: '', upi_id: 'Asha@OkAxis' });
    const user = await harness.db.users.get(harness.ctx.userId);
    // Normalised to lower case, because UPI handles are case-insensitive.
    expect(user).toMatchObject({ name: 'Asha', upi_id: 'asha@okaxis', email: null });
  });

  it('rejects a malformed UPI ID', async () => {
    await expect(
      updateProfile(harness.ctx, { name: 'Asha', upi_id: 'not-a-upi-id' }),
    ).rejects.toThrow();
  });
});
