import Dexie, { type EntityTable } from 'dexie';
import type {
  ExpenseRow,
  ExpenseSplitRow,
  GroupMemberRow,
  GroupRow,
  MetaRow,
  OutboxEntry,
  SettlementRow,
  UserRow,
} from '@/db/types';

/**
 * The local database — and the application's source of truth.
 *
 * Nothing in the UI ever awaits the network. Components read from these tables
 * through `useLiveQuery`, writes go to these tables first, and sync is a
 * background process that reconciles them later. That ordering is what makes
 * the app work on a plane, and it also makes it feel instant on a good
 * connection, because there is no round trip in the interaction path.
 *
 * ## Index design
 *
 * Indexes here are not decoration — each one exists for a query the UI makes
 * on every render:
 *
 * - `[group_id+deleted]` compound indexes serve "live rows in this group",
 *   which is the single most common query in the app. Without the compound
 *   index Dexie would scan the group's rows and filter tombstones in JS.
 * - `deleted` is `0 | 1` rather than a boolean because IndexedDB cannot index
 *   booleans at all.
 * - The outbox uses an auto-incrementing `seq` so it drains in FIFO order,
 *   which is independent of the HLC: operations must be *sent* in the order
 *   they were made, even though they are *merged* by HLC.
 */
export class SplitSyncDatabase extends Dexie {
  declare users: EntityTable<UserRow, 'id'>;
  declare groups: EntityTable<GroupRow, 'id'>;
  declare group_members: EntityTable<GroupMemberRow, 'id'>;
  declare expenses: EntityTable<ExpenseRow, 'id'>;
  declare expense_splits: EntityTable<ExpenseSplitRow, 'id'>;
  declare settlements: EntityTable<SettlementRow, 'id'>;
  declare outbox: EntityTable<OutboxEntry, 'seq'>;
  declare meta: EntityTable<MetaRow, 'key'>;

  constructor(name = 'splitsync') {
    super(name);

    this.version(1).stores({
      users: 'id, email, deleted',
      groups: 'id, deleted, updated_at, invite_code',
      group_members: 'id, group_id, user_id, [group_id+deleted]',
      expenses: 'id, group_id, date, paid_by_member_id, [group_id+deleted]',
      expense_splits: 'id, expense_id, member_id, group_id, [expense_id+deleted]',
      settlements: 'id, group_id, from_member_id, to_member_id, [group_id+deleted]',
      // `&op_id` is unique: it is the server's idempotency key, so a duplicate
      // locally would mean the same change could be applied twice.
      outbox: '++seq, &op_id, table, row_id, hlc',
      meta: 'key',
    });
  }
}

/**
 * The singleton used by the app.
 *
 * Tests construct their own instance against `fake-indexeddb` instead of
 * importing this one, so they never share state with each other.
 */
export const db = new SplitSyncDatabase();

/** Wipe every table. Used by tests and by "sign out" in Phase 4. */
export async function clearDatabase(database: SplitSyncDatabase = db): Promise<void> {
  await database.transaction(
    'rw',
    [
      database.users,
      database.groups,
      database.group_members,
      database.expenses,
      database.expense_splits,
      database.settlements,
      database.outbox,
      database.meta,
    ],
    async () => {
      await Promise.all([
        database.users.clear(),
        database.groups.clear(),
        database.group_members.clear(),
        database.expenses.clear(),
        database.expense_splits.clear(),
        database.settlements.clear(),
        database.outbox.clear(),
        database.meta.clear(),
      ]);
    },
  );
}
