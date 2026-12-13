import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from '../helpers/database';
import { createGroup, deleteGroup, leaveGroup, updateGroup } from '@/db/repositories/groups';
import { addMember, canRemoveMember, removeMember } from '@/db/repositories/members';
import {
  ExpenseValidationError,
  createExpense,
  deleteExpense,
  updateExpense,
} from '@/db/repositories/expenses';
import {
  getGroup,
  listExpenses,
  listGroups,
  listMembers,
  listSplitsForExpense,
} from '@/db/queries';
import { computeSplits } from '@/features/expenses/splits';
import { signedPaise, type Paise } from '@/lib/money';
import { decodeHlc } from '@/sync/hlc';
import { applyOperations } from '@/sync/merge';

const p = (value: number): Paise => signedPaise(value);

let harness: TestHarness;

beforeEach(async () => {
  harness = await createTestHarness();
});

afterEach(async () => {
  await harness.close();
});

/** A group with three members: the creator plus two guests. */
async function seedGroup() {
  const { ctx } = harness;
  const { group, creatorMember } = await createGroup(ctx, { name: 'Goa trip', emoji: '🏖️' });
  // People are added one after another, not all in the same instant.
  harness.advance(1000);
  const asha = await addMember(ctx, group.id, { kind: 'guest', name: 'Asha' });
  harness.advance(1000);
  const ravi = await addMember(ctx, group.id, { kind: 'guest', name: 'Ravi' });
  return { group, creatorMember, asha, ravi };
}

const equalSplits = (total: Paise, memberIds: readonly string[]) =>
  computeSplits({
    total,
    splitType: 'equal',
    participants: memberIds.map((memberId) => ({ memberId, included: true, value: '' })),
  }).splits;

describe('createGroup()', () => {
  it('creates the group with its creator already a member', async () => {
    const { group } = await createGroup(harness.ctx, { name: 'Goa trip', emoji: '🏖️' });

    expect(await getGroup(group.id, harness.db)).toMatchObject({
      name: 'Goa trip',
      emoji: '🏖️',
      created_by: 'user-1',
      deleted: 0,
    });
    const members = await listMembers(group.id, harness.db);
    expect(members).toHaveLength(1);
    expect(members[0]?.user_id).toBe('user-1');
  });

  it('gives the group a shareable invite code', async () => {
    const { group } = await createGroup(harness.ctx, { name: 'Flat 302', emoji: '🏠' });
    expect(group.invite_code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
  });

  it('rejects an invalid name or emoji', async () => {
    await expect(createGroup(harness.ctx, { name: '  ', emoji: '🏖️' })).rejects.toThrow();
    await expect(createGroup(harness.ctx, { name: 'Trip', emoji: 'xx' })).rejects.toThrow();
  });

  it('queues exactly one operation per row written', async () => {
    await createGroup(harness.ctx, { name: 'Goa trip', emoji: '🏖️' });
    const outbox = await harness.db.outbox.toArray();
    expect(outbox.map((entry) => entry.table)).toEqual(['groups', 'group_members']);
  });
});

describe('the write path', () => {
  it('writes the row and its operation in the same transaction', async () => {
    const { group } = await createGroup(harness.ctx, { name: 'Goa trip', emoji: '🏖️' });
    const op = await harness.db.outbox.where({ row_id: group.id }).first();

    expect(op).toBeDefined();
    expect(op?.changed_fields).toMatchObject({ name: 'Goa trip', emoji: '🏖️' });
    expect(op?.device_id).toBe('device-1');
    expect(op?.group_id).toBe(group.id);
  });

  it('never puts id or hlc in changed_fields', async () => {
    const { group } = await createGroup(harness.ctx, { name: 'Goa trip', emoji: '🏖️' });
    const op = await harness.db.outbox.where({ row_id: group.id }).first();
    expect(op?.changed_fields).not.toHaveProperty('id');
    expect(op?.changed_fields).not.toHaveProperty('hlc');
  });

  it('stamps every row with a monotonically increasing HLC', async () => {
    const { group } = await seedGroup();
    harness.advance(5);
    await updateGroup(harness.ctx, group.id, { name: 'Goa 2027' });

    const stamps = (await harness.db.outbox.toArray()).map((entry) => entry.hlc);
    expect([...stamps].sort()).toEqual(stamps);
    expect(new Set(stamps).size).toBe(stamps.length);
    expect(decodeHlc(stamps[0] ?? '').nodeId).toBe('device-1');
  });

  it('skips the write entirely when nothing actually changed', async () => {
    const { group } = await createGroup(harness.ctx, { name: 'Goa trip', emoji: '🏖️' });
    const before = await harness.db.outbox.count();

    await updateGroup(harness.ctx, group.id, { name: 'Goa trip' });

    // A no-op save must not queue an operation, or merely opening a form
    // would wake the sync engine.
    expect(await harness.db.outbox.count()).toBe(before);
  });

  it('persists the clock so a reload cannot reissue a timestamp', async () => {
    await createGroup(harness.ctx, { name: 'Goa trip', emoji: '🏖️' });
    const stored = await harness.db.meta.get('hlc_state');
    expect(stored?.value).toMatchObject({ nodeId: 'device-1' });
  });
});

describe('updateGroup() / deleteGroup() / leaveGroup()', () => {
  it('renames a group', async () => {
    const { group } = await seedGroup();
    harness.advance(10);
    await updateGroup(harness.ctx, group.id, { name: 'Goa 2027', emoji: '🌴' });

    expect(await getGroup(group.id, harness.db)).toMatchObject({
      name: 'Goa 2027',
      emoji: '🌴',
    });
  });

  it('soft-deletes the group and everything inside it', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    await createExpense(harness.ctx, group.id, {
      form: {
        description: 'Dinner',
        amount: '900',
        paid_by_member_id: creatorMember.id,
        split_type: 'equal',
        category: 'food',
        date: '2026-12-13',
      },
      splits: equalSplits(p(90_000), [creatorMember.id, asha.id]),
    });

    await deleteGroup(harness.ctx, group.id);

    expect(await getGroup(group.id, harness.db)).toBeUndefined();
    expect(await listGroups(harness.db)).toEqual([]);
    expect(await listMembers(group.id, harness.db)).toEqual([]);
    expect(await listExpenses(group.id, harness.db)).toEqual([]);

    // Tombstoned, not removed — a hard delete could not sync.
    expect(await harness.db.groups.get(group.id)).toMatchObject({ deleted: 1 });
    const splits = await harness.db.expense_splits.toArray();
    expect(splits.every((split) => split.deleted === 1)).toBe(true);
  });

  it('leaving removes only your own membership', async () => {
    const { group } = await seedGroup();
    await leaveGroup(harness.ctx, group.id);

    const members = await listMembers(group.id, harness.db);
    expect(members.map((member) => member.guest_name)).toEqual(['Asha', 'Ravi']);
    expect(await getGroup(group.id, harness.db)).toBeDefined();
  });
});

describe('members', () => {
  it('adds a guest with no account', async () => {
    const { group } = await seedGroup();
    const members = await listMembers(group.id, harness.db);

    expect(members).toHaveLength(3);
    expect(members[1]).toMatchObject({ guest_name: 'Asha', user_id: null, email: null });
  });

  it('adds an invited member by email', async () => {
    const { group } = await seedGroup();
    const invited = await addMember(harness.ctx, group.id, {
      kind: 'invite',
      email: 'Priya@Example.com',
    });
    expect(invited).toMatchObject({ email: 'priya@example.com', user_id: null });
  });

  it('refuses to remove someone who is part of an expense', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    await createExpense(harness.ctx, group.id, {
      form: {
        description: 'Dinner',
        amount: '900',
        paid_by_member_id: creatorMember.id,
        split_type: 'equal',
        category: 'food',
        date: '2026-12-13',
      },
      splits: equalSplits(p(90_000), [creatorMember.id, asha.id]),
    });

    expect(await canRemoveMember(harness.ctx, asha)).toMatchObject({ ok: false });
    await expect(removeMember(harness.ctx, asha)).rejects.toThrow(/existing expenses/);
    expect(await listMembers(group.id, harness.db)).toHaveLength(3);
  });

  it('removes a member who has no expenses', async () => {
    const { group, ravi } = await seedGroup();
    expect(await canRemoveMember(harness.ctx, ravi)).toMatchObject({ ok: true });

    await removeMember(harness.ctx, ravi);
    const names = (await listMembers(group.id, harness.db)).map((m) => m.guest_name);
    expect(names).not.toContain('Ravi');
  });
});

describe('expenses', () => {
  const form = (overrides: Record<string, string> = {}) => ({
    description: 'Dinner at Pind',
    amount: '1000',
    paid_by_member_id: 'replace-me',
    split_type: 'equal' as const,
    category: 'food' as const,
    date: '2026-12-13',
    ...overrides,
  });

  it('creates an expense with balanced splits', async () => {
    const { group, creatorMember, asha, ravi } = await seedGroup();
    const ids = [creatorMember.id, asha.id, ravi.id];

    const expense = await createExpense(harness.ctx, group.id, {
      form: form({ paid_by_member_id: creatorMember.id }),
      splits: equalSplits(p(100_000), ids),
    });

    expect(expense.amount_paise).toBe(100_000);
    const splits = await listSplitsForExpense(expense.id, harness.db);
    expect(splits).toHaveLength(3);
    expect(splits.reduce((sum, split) => sum + split.amount_paise, 0)).toBe(100_000);
  });

  it('rejects splits that do not add up — the invariant, enforced at the boundary', async () => {
    const { group, creatorMember, asha } = await seedGroup();

    await expect(
      createExpense(harness.ctx, group.id, {
        form: form({ paid_by_member_id: creatorMember.id }),
        splits: [
          { member_id: creatorMember.id, amount_paise: p(40_000) },
          { member_id: asha.id, amount_paise: p(40_000) },
        ],
      }),
    ).rejects.toThrow(ExpenseValidationError);

    expect(await listExpenses(group.id, harness.db)).toEqual([]);
    // The failed write must leave nothing behind in the outbox either.
    expect(await harness.db.outbox.where({ table: 'expenses' }).count()).toBe(0);
  });

  it('rejects an empty split list and duplicated members', async () => {
    const { group, creatorMember } = await seedGroup();
    await expect(
      createExpense(harness.ctx, group.id, {
        form: form({ paid_by_member_id: creatorMember.id }),
        splits: [],
      }),
    ).rejects.toThrow(/at least one person/);

    await expect(
      createExpense(harness.ctx, group.id, {
        form: form({ paid_by_member_id: creatorMember.id }),
        splits: [
          { member_id: creatorMember.id, amount_paise: p(50_000) },
          { member_id: creatorMember.id, amount_paise: p(50_000) },
        ],
      }),
    ).rejects.toThrow(/twice/);
  });

  it('stores every split type', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    const participants = [creatorMember.id, asha.id].map((memberId) => ({
      memberId,
      included: true,
      value: '',
    }));

    const percent = computeSplits({
      total: p(100_000),
      splitType: 'percent',
      participants: participants.map((participant, index) => ({
        ...participant,
        value: index === 0 ? '70' : '30',
      })),
    });
    const expense = await createExpense(harness.ctx, group.id, {
      form: form({ paid_by_member_id: creatorMember.id, split_type: 'percent' }),
      splits: percent.splits,
    });

    expect(expense.split_type).toBe('percent');
    const splits = await listSplitsForExpense(expense.id, harness.db);
    expect(splits.map((split) => split.amount_paise).sort((a, b) => a - b)).toEqual([
      30_000, 70_000,
    ]);
  });

  it('replaces splits wholesale when the expense is edited', async () => {
    const { group, creatorMember, asha, ravi } = await seedGroup();
    const expense = await createExpense(harness.ctx, group.id, {
      form: form({ paid_by_member_id: creatorMember.id }),
      splits: equalSplits(p(100_000), [creatorMember.id, asha.id]),
    });

    harness.advance(1000);
    await updateExpense(harness.ctx, expense.id, {
      form: form({ paid_by_member_id: creatorMember.id, amount: '1200' }),
      splits: equalSplits(p(120_000), [creatorMember.id, asha.id, ravi.id]),
    });

    const splits = await listSplitsForExpense(expense.id, harness.db);
    expect(splits).toHaveLength(3);
    expect(splits.reduce((sum, split) => sum + split.amount_paise, 0)).toBe(120_000);

    const stored = await harness.db.expenses.get(expense.id);
    expect(stored?.amount_paise).toBe(120_000);

    // The old splits are tombstoned, not dropped, so other devices learn.
    const all = await harness.db.expense_splits.where({ expense_id: expense.id }).toArray();
    expect(all.filter((split) => split.deleted === 1)).toHaveLength(2);
  });

  it('refuses to save an edit whose splits stop adding up', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    const expense = await createExpense(harness.ctx, group.id, {
      form: form({ paid_by_member_id: creatorMember.id }),
      splits: equalSplits(p(100_000), [creatorMember.id, asha.id]),
    });

    await expect(
      updateExpense(harness.ctx, expense.id, {
        form: form({ paid_by_member_id: creatorMember.id, amount: '1200' }),
        splits: equalSplits(p(100_000), [creatorMember.id, asha.id]),
      }),
    ).rejects.toThrow(ExpenseValidationError);

    expect((await harness.db.expenses.get(expense.id))?.amount_paise).toBe(100_000);
  });

  it('soft-deletes an expense together with its splits', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    const expense = await createExpense(harness.ctx, group.id, {
      form: form({ paid_by_member_id: creatorMember.id }),
      splits: equalSplits(p(100_000), [creatorMember.id, asha.id]),
    });

    await deleteExpense(harness.ctx, expense.id);

    expect(await listExpenses(group.id, harness.db)).toEqual([]);
    expect(await listSplitsForExpense(expense.id, harness.db)).toEqual([]);
    expect(await harness.db.expenses.get(expense.id)).toMatchObject({ deleted: 1 });
  });

  it('lists expenses newest first', async () => {
    const { group, creatorMember, asha } = await seedGroup();
    const ids = [creatorMember.id, asha.id];
    for (const date of ['2026-12-10', '2026-12-13', '2026-12-11']) {
      harness.advance(1000);
      await createExpense(harness.ctx, group.id, {
        form: form({ paid_by_member_id: creatorMember.id, date }),
        splits: equalSplits(p(100_000), ids),
      });
    }

    const dates = (await listExpenses(group.id, harness.db)).map((expense) => expense.date);
    expect(dates).toEqual(['2026-12-13', '2026-12-11', '2026-12-10']);
  });
});

describe('isolation between groups', () => {
  it('never leaks rows from one group into another', async () => {
    const first = await seedGroup();
    const second = await createGroup(harness.ctx, { name: 'Flat 302', emoji: '🏠' });

    await createExpense(harness.ctx, first.group.id, {
      form: {
        description: 'Dinner',
        amount: '900',
        paid_by_member_id: first.creatorMember.id,
        split_type: 'equal',
        category: 'food',
        date: '2026-12-13',
      },
      splits: equalSplits(p(90_000), [first.creatorMember.id, first.asha.id]),
    });

    expect(await listExpenses(second.group.id, harness.db)).toEqual([]);
    expect(await listMembers(second.group.id, harness.db)).toHaveLength(1);
  });
});

describe('the write path and the sync log agree', () => {
  it('stamps a field clock for exactly the fields its operation advertises', async () => {
    // The receiving device derives field clocks from the operation. If the
    // writer stamped a different set, the same history would produce
    // different versions on different devices and the merge would diverge.
    const { group } = await createGroup(harness.ctx, { name: 'Goa', emoji: '🏖️' });
    harness.advance(100);
    await updateGroup(harness.ctx, group.id, { name: 'Goa 2027' });

    const stored = await harness.db.groups.get(group.id);
    const ops = await harness.db.outbox.toArray();
    const rename = ops.filter((op) => op.row_id === group.id).at(-1);

    expect(Object.keys(rename?.changed_fields ?? {}).sort()).toEqual([
      'name',
      'updated_at',
      'updated_by',
    ]);
    expect(rename?.changed_fields['name']).toBe('Goa 2027');
    // Those three fields moved to the new version; the rest kept theirs.
    expect(stored?.field_hlc['name']).toBe(rename?.hlc);
    expect(stored?.field_hlc['updated_at']).toBe(rename?.hlc);
    expect(stored?.field_hlc['emoji']).not.toBe(rename?.hlc);
    expect(stored?.hlc).toBe(rename?.hlc);
  });

  it('replaying a local write onto a fresh device reproduces the same row', async () => {
    // The real convergence check: take the operations this device queued,
    // replay them into an empty store, and the row must come out identical
    // to the one written directly — versions included.
    const { group } = await createGroup(harness.ctx, { name: 'Goa', emoji: '🏖️' });
    harness.advance(100);
    await updateGroup(harness.ctx, group.id, { name: 'Goa 2027', emoji: '⛱️' });

    const direct = await harness.db.groups.get(group.id);
    const ops = (await harness.db.outbox.toArray()).filter((op) => op.row_id === group.id);
    const replayed = applyOperations(new Map(), ops).get(group.id);

    expect(replayed).toEqual(direct);
  });

  it('a no-op save queues nothing and leaves every version untouched', async () => {
    const { group } = await createGroup(harness.ctx, { name: 'Goa', emoji: '🏖️' });
    const before = await harness.db.groups.get(group.id);
    const queuedBefore = await harness.db.outbox.count();

    harness.advance(100);
    await updateGroup(harness.ctx, group.id, { name: 'Goa', emoji: '🏖️' });

    expect(await harness.db.outbox.count()).toBe(queuedBefore);
    expect(await harness.db.groups.get(group.id)).toEqual(before);
  });
});
