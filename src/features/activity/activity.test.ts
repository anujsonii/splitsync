import { describe, expect, it } from 'vitest';
import {
  buildActivity,
  describeActivity,
  formatDay,
  groupByDay,
  type ActivityInput,
} from '@/features/activity/activity';
import { paise } from '@/lib/money';
import type { ExpenseRow, GroupMemberRow, GroupRow, SettlementRow } from '@/db/types';

const meta = {
  hlc: '000000000000001:00000:dev',
  field_hlc: {},
  updated_by: 'u1',
  updated_at: '2026-12-13T09:00:00.000Z',
  deleted: 0 as const,
};

const names = new Map([
  ['m1', 'Asha'],
  ['m2', 'Ravi'],
]);

const group = (overrides: Partial<GroupRow> = {}): GroupRow => ({
  id: 'g1',
  name: 'Goa',
  emoji: '🏖️',
  created_by: 'u1',
  created_at: '2026-12-13T09:00:00.000Z',
  invite_code: 'abc',
  ...meta,
  ...overrides,
});

const member = (overrides: Partial<GroupMemberRow> = {}): GroupMemberRow => ({
  id: 'm1',
  group_id: 'g1',
  user_id: null,
  guest_name: 'Asha',
  email: null,
  joined_at: '2026-12-13T09:05:00.000Z',
  ...meta,
  ...overrides,
});

const expense = (overrides: Partial<ExpenseRow> = {}): ExpenseRow => ({
  id: 'e1',
  group_id: 'g1',
  description: 'Dinner',
  amount_paise: paise(50_000),
  currency: 'INR',
  paid_by_member_id: 'm1',
  split_type: 'equal',
  date: '2026-12-13',
  category: 'food',
  receipt_image: null,
  created_by: 'u1',
  created_at: '2026-12-13T10:00:00.000Z',
  ...meta,
  updated_at: '2026-12-13T10:00:00.000Z',
  ...overrides,
});

const settlement = (overrides: Partial<SettlementRow> = {}): SettlementRow => ({
  id: 's1',
  group_id: 'g1',
  from_member_id: 'm2',
  to_member_id: 'm1',
  amount_paise: paise(25_000),
  method: 'upi',
  note: null,
  created_at: '2026-12-13T11:00:00.000Z',
  created_by: 'u1',
  ...meta,
  ...overrides,
});

const input = (overrides: Partial<ActivityInput> = {}): ActivityInput => ({
  groups: [],
  members: [],
  expenses: [],
  settlements: [],
  names,
  ...overrides,
});

describe('buildActivity()', () => {
  it('reports a newly created group', () => {
    const [event] = buildActivity(input({ groups: [group()] }));
    expect(event).toMatchObject({ kind: 'group-created', subject: 'Goa', groupId: 'g1' });
  });

  it('reports an expense with its amount and who paid', () => {
    const events = buildActivity(input({ groups: [group()], expenses: [expense()] }));
    expect(events.find((e) => e.kind === 'expense-added')).toMatchObject({
      subject: 'Dinner',
      amount: paise(50_000),
      counterparty: 'Asha',
    });
  });

  it('reports a settlement as one person paying another', () => {
    const events = buildActivity(input({ groups: [group()], settlements: [settlement()] }));
    const event = events.find((e) => e.kind === 'settlement-recorded');
    expect(describeActivity(event!)).toBe('Ravi paid Asha');
  });

  it('names the group each event belongs to', () => {
    const events = buildActivity(input({ groups: [group()], expenses: [expense()] }));
    expect(events.every((e) => e.groupName === 'Goa')).toBe(true);
  });

  it('falls back when a group is not in the list', () => {
    // An expense can outlive the group row in a partial sync; it must still
    // render rather than crash on an undefined name.
    const events = buildActivity(input({ expenses: [expense()] }));
    expect(events[0]?.groupName).toBe('a group');
  });
});

describe('added versus edited', () => {
  it('does not call a freshly created expense edited', () => {
    // Creating an expense writes the row and its splits in one transaction,
    // and the clock can tick between them. Exact-equality comparison would
    // label every new expense as edited.
    const events = buildActivity(
      input({
        groups: [group()],
        expenses: [
          expense({
            created_at: '2026-12-13T10:00:00.000Z',
            updated_at: '2026-12-13T10:00:00.400Z',
          }),
        ],
      }),
    );

    expect(events.filter((e) => e.kind === 'expense-updated')).toHaveLength(0);
    expect(events.filter((e) => e.kind === 'expense-added')).toHaveLength(1);
  });

  it('reports a genuine later edit as its own event', () => {
    const events = buildActivity(
      input({
        groups: [group()],
        expenses: [
          expense({
            created_at: '2026-12-13T10:00:00.000Z',
            updated_at: '2026-12-13T18:30:00.000Z',
          }),
        ],
      }),
    );

    // Both: the expense was added, and later it was changed.
    expect(events.filter((e) => e.kind === 'expense-added')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'expense-updated')).toHaveLength(1);
  });

  it('attributes an edit to whoever made it, not to the creator', () => {
    const events = buildActivity(
      input({
        groups: [group()],
        expenses: [
          expense({
            created_by: 'u1',
            updated_by: 'u2',
            created_at: '2026-12-13T10:00:00.000Z',
            updated_at: '2026-12-13T18:30:00.000Z',
          }),
        ],
      }),
    );

    expect(events.find((e) => e.kind === 'expense-added')?.actorUserId).toBe('u1');
    expect(events.find((e) => e.kind === 'expense-updated')?.actorUserId).toBe('u2');
  });
});

describe('deletions', () => {
  it('reports a deleted expense as deleted, and only once', () => {
    // A tombstone must not also appear as "added": the row is gone, and
    // showing both would read as the expense still existing.
    const events = buildActivity(input({ groups: [group()], expenses: [expense({ deleted: 1 })] }));

    expect(events.map((e) => e.kind)).toContain('expense-deleted');
    expect(events.filter((e) => e.kind === 'expense-added')).toHaveLength(0);
  });

  it('reports a removed member as having left', () => {
    const events = buildActivity(input({ groups: [group()], members: [member({ deleted: 1 })] }));
    expect(events.find((e) => e.kind === 'member-left')).toBeDefined();
    expect(events.find((e) => e.kind === 'member-joined')).toBeUndefined();
  });

  it('reports a deleted group without also reporting its creation', () => {
    const events = buildActivity(input({ groups: [group({ deleted: 1 })] }));
    expect(events.map((e) => e.kind)).toEqual(['group-deleted']);
  });
});

describe('ordering', () => {
  it('puts the newest event first', () => {
    const events = buildActivity(
      input({
        groups: [group()],
        expenses: [expense()],
        settlements: [settlement()],
        members: [member()],
      }),
    );

    const times = events.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('breaks a tie by id, so the order never flickers between renders', () => {
    const at = '2026-12-13T10:00:00.000Z';
    const first = buildActivity(
      input({
        groups: [group()],
        expenses: [
          expense({ id: 'e2', created_at: at, updated_at: at }),
          expense({ id: 'e1', created_at: at, updated_at: at }),
        ],
      }),
    );
    const second = buildActivity(
      input({
        groups: [group()],
        expenses: [
          expense({ id: 'e1', created_at: at, updated_at: at }),
          expense({ id: 'e2', created_at: at, updated_at: at }),
        ],
      }),
    );

    expect(first.map((e) => e.id)).toEqual(second.map((e) => e.id));
  });

  it('gives every event a distinct id, so React keys do not collide', () => {
    const events = buildActivity(
      input({
        groups: [group()],
        members: [member(), member({ id: 'm2', guest_name: 'Ravi' })],
        expenses: [
          expense({
            created_at: '2026-12-13T10:00:00.000Z',
            updated_at: '2026-12-13T20:00:00.000Z',
          }),
        ],
        settlements: [settlement()],
      }),
    );

    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  });
});

describe('groupByDay()', () => {
  it('buckets events by date, newest bucket first', () => {
    const events = buildActivity(
      input({
        groups: [group()],
        expenses: [
          expense({
            id: 'e1',
            created_at: '2026-12-11T10:00:00.000Z',
            updated_at: '2026-12-11T10:00:00.000Z',
          }),
          expense({
            id: 'e2',
            created_at: '2026-12-13T10:00:00.000Z',
            updated_at: '2026-12-13T10:00:00.000Z',
          }),
        ],
      }),
    );

    const days = groupByDay(events).map(([day]) => day);
    expect(days[0]).toBe('2026-12-13');
    expect(days).toContain('2026-12-11');
  });

  it('returns nothing for an empty feed', () => {
    expect(groupByDay([])).toEqual([]);
  });
});

describe('formatDay()', () => {
  const today = new Date('2026-12-13T20:00:00');

  it('says Today and Yesterday rather than a date', () => {
    expect(formatDay('2026-12-13', today)).toBe('Today');
    expect(formatDay('2026-12-12', today)).toBe('Yesterday');
  });

  it('uses the local day, not the UTC one', () => {
    // In IST, anything before 05:30 is the previous day in UTC. Using the UTC
    // day would file a 2am expense under yesterday and leave "Today" empty.
    const earlyMorning = new Date('2026-12-13T02:00:00');
    expect(formatDay('2026-12-13', earlyMorning)).toBe('Today');
  });

  it('omits the year for an earlier date in the same year', () => {
    expect(formatDay('2026-03-04', today)).toBe('4 Mar');
  });

  it('includes the year for a date in another year', () => {
    expect(formatDay('2025-03-04', today)).toContain('2025');
  });
});

describe('describeActivity()', () => {
  it('reads as a sentence fragment after a name', () => {
    const events = buildActivity(input({ groups: [group()], expenses: [expense()] }));
    const added = events.find((e) => e.kind === 'expense-added');
    expect(describeActivity(added!)).toBe('added Dinner');
  });
});
