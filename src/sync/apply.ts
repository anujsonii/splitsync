import type { Table } from 'dexie';
import { META_KEYS, type Operation, type SyncedTable } from '@/db/types';
import type { WriteContext } from '@/db/write';
import { applyOperation, groupByTable, type MergeableRow } from '@/sync/merge';

/**
 * Landing pulled operations in the local database.
 *
 * This is the mirror image of `applyWrites`, and the difference between them
 * is the whole point: a local write updates a row **and queues an operation**,
 * while a remote operation updates a row and queues **nothing**. If this path
 * went through `applyWrites`, every change received would be pushed straight
 * back, and two devices would volley the same edit between them forever.
 *
 * Three things happen in one transaction, and all three have to be atomic
 * together:
 *
 * 1. the merged rows are written,
 * 2. the local clock observes the remote timestamps, so the next local write
 *    is causally after everything this device has seen,
 * 3. the pull cursor advances.
 *
 * If the cursor advanced without the rows landing, those operations would be
 * skipped forever and the device would be permanently missing data. If the
 * rows landed without the cursor advancing, the next pull would re-apply them
 * — harmless, because the merge is idempotent, which is exactly why that is
 * the safe direction to fail in.
 */

export interface ApplyStats {
  readonly created: number;
  readonly updated: number;
  readonly ignored: number;
}

/** A conservative default: large enough to be efficient, small enough that a
 * single transaction stays short and the UI keeps repainting. */
export const PULL_PAGE_SIZE = 500;

function tablesFor(ctx: WriteContext): Table[] {
  return [
    ctx.db.users,
    ctx.db.groups,
    ctx.db.group_members,
    ctx.db.expenses,
    ctx.db.expense_splits,
    ctx.db.settlements,
    ctx.db.meta,
  ] as Table[];
}

/**
 * Merge a batch of remote operations and advance the cursor.
 *
 * Operations from this very device are applied too, rather than skipped as an
 * optimisation. They are no-ops when the local row is already current, and
 * applying them means a device whose IndexedDB was cleared rebuilds itself
 * from the log on the next pull instead of silently losing its own history.
 */
export async function applyRemoteOperations(
  ctx: WriteContext,
  operations: readonly Operation[],
  cursor: string | null,
): Promise<ApplyStats> {
  let created = 0;
  let updated = 0;
  let ignored = 0;

  await ctx.db.transaction('rw', tablesFor(ctx), async () => {
    for (const [tableName, batch] of groupByTable(operations)) {
      const table = ctx.db.table<MergeableRow, string>(tableName satisfies SyncedTable);

      // Rows are loaded once and merged in memory, so several operations
      // touching one row in the same batch see each other's effect. Reloading
      // per operation would be correct but much slower on a first sync, which
      // is the case that matters: it replays the group's entire history.
      const ids = [...new Set(batch.map((operation) => operation.row_id))];
      const loaded = await table.bulkGet(ids);
      const rows = new Map<string, MergeableRow>();
      ids.forEach((id, index) => {
        const row = loaded[index];
        if (row !== undefined) {
          rows.set(id, row);
        }
      });

      const dirty = new Set<string>();
      for (const operation of batch) {
        const result = applyOperation(rows.get(operation.row_id), operation);
        if (result.row === null) {
          ignored += 1;
          continue;
        }
        if (result.outcome === 'created') {
          created += 1;
        } else {
          updated += 1;
        }
        rows.set(operation.row_id, result.row);
        dirty.add(operation.row_id);
      }

      const toWrite = [...dirty].map((id) => rows.get(id)).filter((row) => row !== undefined);
      if (toWrite.length > 0) {
        await table.bulkPut(toWrite);
      }
    }

    // Move the clock past every timestamp just seen. Without this, a device
    // whose wall clock is behind would keep issuing timestamps that lose every
    // comparison, so its edits would be silently discarded as stale.
    for (const operation of operations) {
      ctx.clock.observe(operation.hlc);
    }
    await ctx.db.meta.put({ key: META_KEYS.hlcState, value: ctx.clock.state() });

    if (cursor !== null) {
      await ctx.db.meta.put({ key: META_KEYS.lastPulledCursor, value: cursor });
    }
  });

  return { created, updated, ignored };
}

/** The cursor this device last pulled, or null if it never has. */
export async function readPullCursor(ctx: WriteContext): Promise<string | null> {
  const row = await ctx.db.meta.get(META_KEYS.lastPulledCursor);
  return typeof row?.value === 'string' ? row.value : null;
}
