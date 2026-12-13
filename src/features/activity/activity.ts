import type { ExpenseRow, GroupMemberRow, GroupRow, IsoTimestamp, SettlementRow } from '@/db/types';
import type { Paise } from '@/lib/money';

/**
 * The activity feed.
 *
 * ## Where it comes from, and why not the operation log
 *
 * The obvious source is the outbox — it literally is a list of everything that
 * happened. It is also the wrong source: outbox entries are deleted the moment
 * the server confirms them, so a synced device's log is empty, and a feed
 * built on it would show activity only until it worked. The received
 * operations are not kept either, for the same reason the app does not keep
 * every version of every row: unbounded local growth for a screen nobody
 * scrolls past the first page of.
 *
 * So the feed is *derived* from the rows themselves. Each one already carries
 * `created_at`, `updated_at`, `updated_by` and its tombstone flag, which is
 * enough to say what happened and when — at the cost of knowing only the most
 * recent change to each row rather than its full history. For a feed whose job
 * is "what has the group been up to", that is the right trade.
 *
 * Kept pure so the ordering and the add-versus-edit rule can be tested without
 * a database.
 */

export type ActivityKind =
  | 'group-created'
  | 'group-updated'
  | 'group-deleted'
  | 'member-joined'
  | 'member-left'
  | 'expense-added'
  | 'expense-updated'
  | 'expense-deleted'
  | 'settlement-recorded'
  | 'settlement-deleted';

export interface ActivityEvent {
  /** Stable, so React keys do not churn as the feed updates. */
  readonly id: string;
  readonly kind: ActivityKind;
  readonly at: IsoTimestamp;
  readonly groupId: string;
  readonly groupName: string;
  /** The user who made the change; empty for rows written before sign-in. */
  readonly actorUserId: string;
  /** What the event is about: an expense description, a member's name. */
  readonly subject: string;
  /** Present on money events, for the amount column. */
  readonly amount: Paise | null;
  /** Second party on a settlement. */
  readonly counterparty: string | null;
}

export interface ActivityInput {
  readonly groups: readonly GroupRow[];
  readonly members: readonly GroupMemberRow[];
  readonly expenses: readonly ExpenseRow[];
  readonly settlements: readonly SettlementRow[];
  /** Member id to display name. */
  readonly names: ReadonlyMap<string, string>;
}

/**
 * How close two timestamps must be to count as the same action.
 *
 * A row is "added" when it has never been touched since, but creating an
 * expense writes the row and its splits in one transaction and the clock can
 * tick between them. Comparing for exact equality would label a freshly
 * created expense as edited, so anything within a second of creation counts as
 * the creation itself.
 */
const SAME_ACTION_MS = 1_000;

function wasEdited(createdAt: IsoTimestamp, updatedAt: IsoTimestamp): boolean {
  return Date.parse(updatedAt) - Date.parse(createdAt) > SAME_ACTION_MS;
}

/**
 * Build the feed, newest first.
 *
 * Ties are broken by id so the order is total and stable: two expenses added
 * in the same millisecond must not swap places between renders.
 */
export function buildActivity({
  groups,
  members,
  expenses,
  settlements,
  names,
}: ActivityInput): ActivityEvent[] {
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const nameOf = (memberId: string): string => names.get(memberId) ?? 'Someone';
  const events: ActivityEvent[] = [];

  const context = (groupId: string) => ({
    groupId,
    groupName: groupNames.get(groupId) ?? 'a group',
  });

  for (const group of groups) {
    if (group.deleted === 1) {
      events.push({
        id: `group-deleted:${group.id}`,
        kind: 'group-deleted',
        at: group.updated_at,
        ...context(group.id),
        actorUserId: group.updated_by,
        subject: group.name,
        amount: null,
        counterparty: null,
      });
      continue;
    }

    events.push({
      id: `group-created:${group.id}`,
      kind: 'group-created',
      at: group.created_at,
      ...context(group.id),
      actorUserId: group.created_by,
      subject: group.name,
      amount: null,
      counterparty: null,
    });

    if (wasEdited(group.created_at, group.updated_at)) {
      events.push({
        id: `group-updated:${group.id}:${group.hlc}`,
        kind: 'group-updated',
        at: group.updated_at,
        ...context(group.id),
        actorUserId: group.updated_by,
        subject: group.name,
        amount: null,
        counterparty: null,
      });
    }
  }

  for (const member of members) {
    events.push({
      id: `member:${member.id}:${member.deleted === 1 ? 'left' : 'joined'}`,
      kind: member.deleted === 1 ? 'member-left' : 'member-joined',
      at: member.deleted === 1 ? member.updated_at : member.joined_at,
      ...context(member.group_id),
      actorUserId: member.updated_by,
      subject: nameOf(member.id),
      amount: null,
      counterparty: null,
    });
  }

  for (const expense of expenses) {
    if (expense.deleted === 1) {
      events.push({
        id: `expense-deleted:${expense.id}`,
        kind: 'expense-deleted',
        at: expense.updated_at,
        ...context(expense.group_id),
        actorUserId: expense.updated_by,
        subject: expense.description,
        amount: expense.amount_paise,
        counterparty: null,
      });
      continue;
    }

    events.push({
      id: `expense-added:${expense.id}`,
      kind: 'expense-added',
      at: expense.created_at,
      ...context(expense.group_id),
      actorUserId: expense.created_by,
      subject: expense.description,
      amount: expense.amount_paise,
      counterparty: nameOf(expense.paid_by_member_id),
    });

    if (wasEdited(expense.created_at, expense.updated_at)) {
      events.push({
        id: `expense-updated:${expense.id}:${expense.hlc}`,
        kind: 'expense-updated',
        at: expense.updated_at,
        ...context(expense.group_id),
        actorUserId: expense.updated_by,
        subject: expense.description,
        amount: expense.amount_paise,
        counterparty: nameOf(expense.paid_by_member_id),
      });
    }
  }

  for (const settlement of settlements) {
    const deleted = settlement.deleted === 1;
    events.push({
      id: `settlement:${settlement.id}:${deleted ? 'deleted' : 'recorded'}`,
      kind: deleted ? 'settlement-deleted' : 'settlement-recorded',
      at: deleted ? settlement.updated_at : settlement.created_at,
      ...context(settlement.group_id),
      actorUserId: settlement.created_by,
      subject: nameOf(settlement.from_member_id),
      amount: settlement.amount_paise,
      counterparty: nameOf(settlement.to_member_id),
    });
  }

  return events.sort((a, b) => {
    const byTime = Date.parse(b.at) - Date.parse(a.at);
    return byTime === 0 ? a.id.localeCompare(b.id) : byTime;
  });
}

/** Group events under a day heading, keeping the newest-first order. */
export function groupByDay(events: readonly ActivityEvent[]): [string, ActivityEvent[]][] {
  const days = new Map<string, ActivityEvent[]>();
  for (const event of events) {
    const day = event.at.slice(0, 10);
    const list = days.get(day);
    if (list === undefined) {
      days.set(day, [event]);
    } else {
      list.push(event);
    }
  }
  return [...days.entries()];
}

/**
 * A day heading a person reads, rather than a date they decode.
 *
 * "Today" and "Yesterday" are what the recent entries actually are, and those
 * are the entries anyone looks at.
 */
export function formatDay(day: string, today: Date = new Date()): string {
  const todayKey = toLocalDay(today);
  if (day === todayKey) {
    return 'Today';
  }
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === toLocalDay(yesterday)) {
    return 'Yesterday';
  }
  const parsed = new Date(`${day}T00:00:00`);
  return parsed.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: parsed.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

/**
 * A date's day key in local time.
 *
 * `toISOString().slice(0, 10)` would be the UTC day, which in IST is yesterday
 * for anything before 05:30 — so an expense added at 2am would be filed under
 * the wrong heading, and "Today" would be missing.
 */
function toLocalDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(year)}-${month}-${day}`;
}

/** The sentence shown for an event. */
export function describeActivity(event: ActivityEvent): string {
  switch (event.kind) {
    case 'group-created':
      return `created ${event.subject}`;
    case 'group-updated':
      return `updated ${event.subject}`;
    case 'group-deleted':
      return `deleted ${event.subject}`;
    case 'member-joined':
      return `added ${event.subject}`;
    case 'member-left':
      return `removed ${event.subject}`;
    case 'expense-added':
      return `added ${event.subject}`;
    case 'expense-updated':
      return `edited ${event.subject}`;
    case 'expense-deleted':
      return `deleted ${event.subject}`;
    case 'settlement-recorded':
      return `${event.subject} paid ${event.counterparty ?? 'someone'}`;
    case 'settlement-deleted':
      return `undid a payment from ${event.subject}`;
  }
}
