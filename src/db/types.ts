import type { Paise } from '@/lib/money';

/**
 * The shared data model.
 *
 * These row shapes are the contract between three places: the Dexie tables
 * (IndexedDB), the Postgres tables created in Phase 4, and the operation log
 * that moves changes between them. They are intentionally flat and free of
 * nested objects, because the sync engine merges *per field* — a nested object
 * would have to be merged whole, losing the field-level resolution that lets
 * two people edit an expense's amount and its description at the same time
 * without either losing work.
 *
 * ## Conventions
 *
 * - `snake_case` field names, matching Postgres, so an operation's
 *   `changed_fields` can be applied to either side without translation.
 * - Timestamps are ISO-8601 UTC strings. They are for *display and ordering in
 *   the UI only*; conflict resolution uses `hlc`, never these.
 * - `deleted` is `0 | 1`, not a boolean, because IndexedDB cannot index
 *   booleans and the UI constantly queries "live rows in this group".
 * - Deletes are soft (tombstones). A hard delete cannot sync: a device that
 *   was offline would simply re-create the row on its next push.
 */

/** ISO-8601 UTC instant, e.g. `2026-12-13T09:41:00.000Z`. */
export type IsoTimestamp = string;

/** Encoded hybrid logical clock timestamp — see `src/sync/hlc.ts`. */
export type HlcTimestamp = string;

/** IndexedDB cannot index booleans, so tombstones are stored as 0 | 1. */
export type Flag = 0 | 1;

/** Per-field versions: field name to the HLC of the write that last set it. */
export type FieldClocks = Readonly<Record<string, HlcTimestamp>>;

/**
 * Fields every synced row carries.
 *
 * `hlc` is the row's version — the highest HLC any write to it has carried.
 * It orders rows in the activity feed and answers "has this row changed since
 * I last looked", but it is *not* what conflict resolution compares.
 *
 * `field_hlc` is what makes the merge genuinely field-level. A single
 * row-level version cannot express "Asha's amount is newer but Ravi's
 * description is newer still": whichever write arrived last would own the
 * whole row. Worse, it is not even *convergent* — with one version per row,
 * whether a late-arriving older write may fill in a field depends on what
 * arrived before it, so two devices replaying the same operations in different
 * orders can disagree permanently. Recording the writer of each field
 * separately makes every field resolve to its own highest-HLC write
 * independently, which is order-insensitive by construction.
 *
 * `updated_by` records which user made the change, for the activity feed.
 */
export interface SyncMeta {
  readonly hlc: HlcTimestamp;
  readonly field_hlc: FieldClocks;
  readonly updated_by: string;
  readonly updated_at: IsoTimestamp;
  readonly deleted: Flag;
}

/**
 * A row as a repository supplies it.
 *
 * The version fields are deliberately absent: `applyWrites` owns the clock
 * and derives both of them, so a repository that tried to supply them could
 * only guess. Before this type existed they were filled with placeholder
 * empty strings, which type-checked but meant a row literal did not say what
 * it actually was.
 */
export type Draft<T extends SyncMeta> = Omit<T, 'hlc' | 'field_hlc'>;

export interface UserRow extends SyncMeta {
  readonly id: string;
  /**
   * The Supabase `auth.users.id`, once this device has signed in.
   *
   * Separate from `id` on purpose: the app creates this row before any
   * account exists and group_members already point at `id`, so signing in
   * *links* an account rather than replacing the identity.
   */
  readonly auth_user_id: string | null;
  readonly name: string;
  readonly email: string | null;
  /** UPI virtual payment address, e.g. `asha@okaxis`. Optional. */
  readonly upi_id: string | null;
  readonly avatar_url: string | null;
}

export interface GroupRow extends SyncMeta {
  readonly id: string;
  readonly name: string;
  /** A single emoji used as the group's avatar. */
  readonly emoji: string;
  readonly created_by: string;
  readonly created_at: IsoTimestamp;
  /** Shareable invite code; the link is resolved server-side in Phase 4. */
  readonly invite_code: string;
}

/**
 * Membership of a group.
 *
 * Exactly one of `user_id` and `guest_name` is set. Guests are the common case
 * in India — you split a trip with five people and two of them will never
 * install the app — so a member is a first-class row that may have no account
 * behind it, and expenses reference `group_members.id`, never `users.id`.
 * A guest can later be claimed by a real user without touching any expense.
 */
export interface GroupMemberRow extends SyncMeta {
  readonly id: string;
  readonly group_id: string;
  readonly user_id: string | null;
  readonly guest_name: string | null;
  /** Invite email for a member who has not signed up yet. */
  readonly email: string | null;
  readonly joined_at: IsoTimestamp;
}

export const SPLIT_TYPES = ['equal', 'exact', 'percent', 'shares', 'itemized'] as const;
export type SplitType = (typeof SPLIT_TYPES)[number];

export const EXPENSE_CATEGORIES = ['food', 'travel', 'rent', 'shopping', 'other'] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export interface ExpenseRow extends SyncMeta {
  readonly id: string;
  readonly group_id: string;
  readonly description: string;
  /** Integer paise. Never a float — see `src/lib/money.ts`. */
  readonly amount_paise: Paise;
  /** Only INR today; the column exists so adding a currency is not a migration. */
  readonly currency: 'INR';
  readonly paid_by_member_id: string;
  readonly split_type: SplitType;
  /** Calendar date of the spend, `YYYY-MM-DD` — not an instant. */
  readonly date: string;
  readonly category: ExpenseCategory;
  /** Key into the local blob store; images are never synced. */
  readonly receipt_image: string | null;
  readonly created_by: string;
  readonly created_at: IsoTimestamp;
}

/**
 * One member's share of one expense.
 *
 * Invariant, enforced by the repository: the splits of an expense sum to
 * exactly `expense.amount_paise`.
 */
export interface ExpenseSplitRow extends SyncMeta {
  readonly id: string;
  readonly expense_id: string;
  readonly group_id: string;
  readonly member_id: string;
  readonly amount_paise: Paise;
}

export const SETTLEMENT_METHODS = ['upi', 'cash'] as const;
export type SettlementMethod = (typeof SETTLEMENT_METHODS)[number];

export interface SettlementRow extends SyncMeta {
  readonly id: string;
  readonly group_id: string;
  readonly from_member_id: string;
  readonly to_member_id: string;
  readonly amount_paise: Paise;
  readonly method: SettlementMethod;
  readonly note: string | null;
  readonly created_at: IsoTimestamp;
  readonly created_by: string;
}

/** Tables that take part in sync. */
export const SYNCED_TABLES = [
  'users',
  'groups',
  'group_members',
  'expenses',
  'expense_splits',
  'settlements',
] as const;
export type SyncedTable = (typeof SYNCED_TABLES)[number];

/** Map from table name to its row type, so repositories stay type-safe. */
export interface SyncedRowByTable {
  readonly users: UserRow;
  readonly groups: GroupRow;
  readonly group_members: GroupMemberRow;
  readonly expenses: ExpenseRow;
  readonly expense_splits: ExpenseSplitRow;
  readonly settlements: SettlementRow;
}

export type SyncedRow = SyncedRowByTable[SyncedTable];

/**
 * One entry in the append-only operation log.
 *
 * An operation is a *field-level patch*, not a whole row. Sending whole rows
 * would make the last writer win for the entire record; sending changed fields
 * lets two offline edits to different fields of the same expense both survive.
 */
export interface Operation {
  readonly op_id: string;
  readonly table: SyncedTable;
  readonly row_id: string;
  /** Only the fields this operation changed, already serialisable. */
  readonly changed_fields: Readonly<Record<string, unknown>>;
  readonly hlc: HlcTimestamp;
  readonly device_id: string;
  readonly user_id: string;
  /** Group the row belongs to, so the server can authorise by membership. */
  readonly group_id: string | null;
  readonly created_at: IsoTimestamp;
}

/**
 * An operation waiting to be pushed.
 *
 * `seq` is an auto-incrementing local key, giving the outbox a stable FIFO
 * order independent of the HLC. `attempts` and `last_error` drive the
 * exponential backoff in Phase 5.
 */
export interface OutboxEntry extends Operation {
  readonly seq?: number;
  readonly attempts: number;
  readonly last_error: string | null;
}

/** Simple key/value store for local state that is not synced. */
export interface MetaRow {
  readonly key: string;
  readonly value: unknown;
}

export const META_KEYS = {
  currentUserId: 'current_user_id',
  hlcState: 'hlc_state',
  lastPulledCursor: 'last_pulled_cursor',
} as const;
