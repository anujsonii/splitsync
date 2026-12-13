import type { Table } from 'dexie';
import type { SplitSyncDatabase } from '@/db/db';
import {
  META_KEYS,
  type FieldClocks,
  type IsoTimestamp,
  type OutboxEntry,
  type SyncedRowByTable,
  type SyncedTable,
} from '@/db/types';
import { buildOperation, diffFields, isEmptyOperation } from '@/sync/operations';
import type { HlcClock } from '@/sync/hlc';

/**
 * The single write path.
 *
 * **Every** local mutation goes through {@link applyWrites}. It updates the
 * row and appends the matching operation to the outbox *inside one Dexie
 * transaction*, so the two can never disagree: either the change and its
 * operation both land, or neither does. If they could diverge, a crash between
 * the two statements would produce a change that exists locally and can never
 * be pushed — silent, permanent data loss on the other devices.
 *
 * Repositories express intent ("rename this group"); this module owns the
 * mechanics every mutation shares — versioning with the HLC, stamping
 * `updated_by`/`updated_at`, diffing, and queueing.
 */

export interface WriteContext {
  readonly db: SplitSyncDatabase;
  readonly userId: string;
  readonly deviceId: string;
  readonly clock: HlcClock;
  readonly now: () => Date;
}

export interface RowWrite {
  readonly table: SyncedTable;
  readonly id: string;
  /** Used to authorise the push server-side; null only for `users` rows. */
  readonly groupId: string | null;
  readonly changes: Readonly<Record<string, unknown>>;
}

/**
 * Build a typed write descriptor.
 *
 * The descriptor is structurally untyped so one transaction can carry writes
 * to several tables, but this helper keeps every *call site* type-checked
 * against the real row shape.
 */
export function rowWrite<T extends SyncedTable>(
  table: T,
  id: string,
  groupId: string | null,
  changes: Partial<SyncedRowByTable[T]>,
): RowWrite {
  return { table, id, groupId, changes };
}

/**
 * Advance the field clocks for the fields this write touches.
 *
 * Fields the write did not touch keep whichever version last set them, so a
 * later merge still knows that a concurrent edit elsewhere in the row is
 * newer than *that* field and not newer than this one.
 */
function stampFieldClocks(
  existing: Record<string, unknown> | undefined,
  fields: readonly string[],
  hlc: string,
): FieldClocks {
  const previous = existing?.['field_hlc'];
  const next: Record<string, string> =
    typeof previous === 'object' && previous !== null
      ? { ...(previous as Record<string, string>) }
      : {};
  for (const field of fields) {
    next[field] = hlc;
  }
  return next;
}

/** Every table a write may touch, so the transaction scope is always valid. */
function transactionTables(db: SplitSyncDatabase): Table[] {
  return [
    db.users,
    db.groups,
    db.group_members,
    db.expenses,
    db.expense_splits,
    db.settlements,
    db.outbox,
    db.meta,
  ] as Table[];
}

/**
 * Apply a batch of row changes atomically, queueing one operation per row that
 * actually changed.
 *
 * Returns the operations queued, which the caller can use to trigger a sync.
 */
export async function applyWrites(
  ctx: WriteContext,
  writes: readonly RowWrite[],
): Promise<readonly OutboxEntry[]> {
  if (writes.length === 0) {
    return [];
  }

  const queued: OutboxEntry[] = [];

  await ctx.db.transaction('rw', transactionTables(ctx.db), async () => {
    for (const write of writes) {
      // Typed per-call-site by `rowWrite`; inside the loop the rows are
      // heterogeneous, so they are handled as plain records.
      const table = ctx.db.table<Record<string, unknown>, string>(write.table);
      const existing = await table.get(write.id);

      // Diff the *requested* fields only. Including the metadata here would
      // make every write look like a change, so a no-op save would still
      // queue an operation and wake the sync engine for nothing.
      const diffed = diffFields(existing, write.changes);
      if (isEmptyOperation(diffed)) {
        continue;
      }

      const hlc = ctx.clock.tick();
      const updatedAt: IsoTimestamp = ctx.now().toISOString();
      const metadata = { updated_at: updatedAt, updated_by: ctx.userId };
      // The operation advertises exactly these fields, so stamping the same
      // set locally keeps this device's field clocks identical to the ones
      // every other device will derive from the operation.
      const changedFields = { ...diffed, ...metadata };

      await table.put({
        ...(existing ?? {}),
        ...write.changes,
        ...metadata,
        id: write.id,
        hlc,
        field_hlc: stampFieldClocks(existing, Object.keys(changedFields), hlc),
      });

      const operation = buildOperation({
        table: write.table,
        rowId: write.id,
        changedFields,
        hlc,
        deviceId: ctx.deviceId,
        userId: ctx.userId,
        groupId: write.groupId,
        now: ctx.now,
      });

      const entry: OutboxEntry = { ...operation, attempts: 0, last_error: null };
      await ctx.db.outbox.add(entry);
      queued.push(entry);
    }

    // Persist the clock in the same transaction. If it were saved afterwards
    // and the tab closed in between, the clock could rewind and re-issue a
    // timestamp it has already used.
    await ctx.db.meta.put({ key: META_KEYS.hlcState, value: ctx.clock.state() });
  });

  return queued;
}

/** Number of changes still waiting to be pushed — drives the status badge. */
export async function pendingOperationCount(db: SplitSyncDatabase): Promise<number> {
  return db.outbox.count();
}
