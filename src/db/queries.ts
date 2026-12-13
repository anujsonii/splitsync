import type { SplitSyncDatabase } from '@/db/db';
import { db } from '@/db/db';
import type {
  ExpenseRow,
  ExpenseSplitRow,
  GroupMemberRow,
  GroupRow,
  SettlementRow,
  UserRow,
} from '@/db/types';
import { ZERO_PAISE, sumPaise, type Paise } from '@/lib/money';

/**
 * Read queries.
 *
 * Every one of these is a plain async function over Dexie, which is what lets
 * the UI wrap them in `useLiveQuery`: Dexie re-runs the query whenever a table
 * it touched changes, so a write anywhere in the app re-renders the screens
 * that care, with no store, no cache invalidation and no refetching.
 *
 * All of them filter tombstones. Deleted rows exist only for the sync engine.
 */

export async function listGroups(database: SplitSyncDatabase = db): Promise<GroupRow[]> {
  const groups = await database.groups.where('deleted').equals(0).toArray();
  // Most recently touched first: the group you are actively splitting is the
  // one you want to reopen.
  return groups.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export async function getGroup(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<GroupRow | undefined> {
  const group = await database.groups.get(groupId);
  return group?.deleted === 0 ? group : undefined;
}

export async function listMembers(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<GroupMemberRow[]> {
  const members = await database.group_members
    .where('[group_id+deleted]')
    .equals([groupId, 0])
    .toArray();
  // Tie-break on id: two members added in the same millisecond must order
  // the same way on every device, or the roster would appear to reshuffle
  // after a sync.
  return members.sort((a, b) => a.joined_at.localeCompare(b.joined_at) || a.id.localeCompare(b.id));
}

export async function listExpenses(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<ExpenseRow[]> {
  const expenses = await database.expenses
    .where('[group_id+deleted]')
    .equals([groupId, 0])
    .toArray();
  // Newest spend first; `created_at` breaks ties within a day so the order is
  // stable rather than whatever IndexedDB returns.
  return expenses.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      b.created_at.localeCompare(a.created_at) ||
      a.id.localeCompare(b.id),
  );
}

export async function listSplitsForExpense(
  expenseId: string,
  database: SplitSyncDatabase = db,
): Promise<ExpenseSplitRow[]> {
  return database.expense_splits.where('[expense_id+deleted]').equals([expenseId, 0]).toArray();
}

export async function listSplitsForGroup(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<ExpenseSplitRow[]> {
  return database.expense_splits
    .where({ group_id: groupId })
    .filter((split) => split.deleted === 0)
    .toArray();
}

export async function listUsers(database: SplitSyncDatabase = db): Promise<UserRow[]> {
  return database.users.where('deleted').equals(0).toArray();
}

/** Total spend in a group — shown on the group card. */
export async function groupTotal(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<Paise> {
  const expenses = await listExpenses(groupId, database);
  if (expenses.length === 0) {
    return ZERO_PAISE;
  }
  return sumPaise(expenses.map((expense) => expense.amount_paise));
}

export interface GroupSummary {
  readonly group: GroupRow;
  readonly memberCount: number;
  readonly total: Paise;
}

/** Everything the groups list needs, in one pass. */
export async function listGroupSummaries(
  database: SplitSyncDatabase = db,
): Promise<GroupSummary[]> {
  const groups = await listGroups(database);
  return Promise.all(
    groups.map(async (group) => ({
      group,
      memberCount: (await listMembers(group.id, database)).length,
      total: await groupTotal(group.id, database),
    })),
  );
}

/** Member id → display name, for rendering expense rows without N queries. */
export async function memberNameMap(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<ReadonlyMap<string, string>> {
  const [members, users] = await Promise.all([listMembers(groupId, database), listUsers(database)]);
  const usersById = new Map(users.map((user) => [user.id, user]));
  return new Map(
    members.map((member) => {
      const guest = member.guest_name;
      if (guest !== null && guest !== '') {
        return [member.id, guest];
      }
      const user = member.user_id === null ? undefined : usersById.get(member.user_id);
      return [member.id, user?.name ?? member.email ?? 'Member'];
    }),
  );
}

export async function listSettlements(
  groupId: string,
  database: SplitSyncDatabase = db,
): Promise<SettlementRow[]> {
  const settlements = await database.settlements
    .where('[group_id+deleted]')
    .equals([groupId, 0])
    .toArray();
  return settlements.sort(
    (a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id),
  );
}
