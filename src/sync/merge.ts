import type { FieldClocks, Operation, SyncedTable } from '@/db/types';
import { isNewer } from '@/sync/hlc';

/**
 * Conflict resolution: field-level last-writer-wins, ordered by HLC.
 *
 * ## The problem
 *
 * Two devices edit the same expense while both are offline. When they sync,
 * one write or the other has to win — and crucially, *both devices must reach
 * the same answer independently*, with no coordination and in whatever order
 * the operations happen to reach them. If they disagree, the group
 * permanently shows different numbers on different phones.
 *
 * ## The rule
 *
 * Every field carries the HLC of the operation that last wrote it
 * (`row.field_hlc`). An incoming operation overwrites a field only if its HLC
 * is greater than that field's current one. Each field therefore settles on
 * its own highest-HLC writer, decided field by field and independently of
 * every other field.
 *
 * Because HLC comparison is a *total* order — physical millis, then counter,
 * then device id as tie-break — every device evaluates "greater" identically.
 *
 * ## Why per field and not per row
 *
 * The obvious design keeps one version per row and applies any operation
 * newer than it. That loses concurrent edits: Asha changes the amount, Ravi
 * changes the description, and whoever's operation lands second owns both
 * fields, silently reverting the other.
 *
 * The subtler and more serious failure is that row-level versioning is **not
 * convergent**. With one version per row you cannot tell whether a field was
 * written by the operation that set that version or merely left untouched by
 * it, so an older operation arriving late has no sound basis for deciding
 * which fields it may still fill in. Any heuristic there — "fill in fields the
 * row does not have yet" is the tempting one — makes the result depend on
 * arrival order, which is precisely what sync must not do. Concretely: a
 * create, an edit and a delete replayed as create→edit→delete and
 * create→delete→edit end with different descriptions. Per-field clocks remove
 * the guesswork, because each field records who last wrote it.
 *
 * ## The three properties the tests pin
 *
 * - **Idempotent**: applying the same operation twice changes nothing, so a
 *   duplicate delivery after a dropped acknowledgement is harmless.
 * - **Commutative**: operations may arrive in any order and the result is the
 *   same, so a device offline for a week catches up correctly.
 * - **Convergent**: two devices that have seen the same set of operations hold
 *   identical rows, whatever order they saw them in.
 */

/** A row as stored locally: flat fields plus sync metadata. */
export type MergeableRow = Record<string, unknown> & {
  readonly id: string;
  readonly hlc: string;
  readonly field_hlc: FieldClocks;
};

export interface MergeResult {
  /** The row to write, or null when the operation should be ignored. */
  readonly row: MergeableRow | null;
  /** Why, for the activity log and for debugging a sync problem. */
  readonly outcome: 'created' | 'updated' | 'ignored-older' | 'ignored-duplicate';
}

/**
 * Fields an operation may never set.
 *
 * `id` comes from `row_id` and `hlc` from the operation itself. `field_hlc` is
 * derived locally from the operations applied; accepting any of them from the
 * payload would let a malformed or hostile operation rewrite a row's identity
 * or forge its versions.
 */
const PROTECTED_FIELDS: ReadonlySet<string> = new Set(['id', 'hlc', 'field_hlc']);

/**
 * The version a field is currently at.
 *
 * Falls back to the row's own HLC for a field that has a value but no
 * recorded writer. That only happens for rows written before this device
 * tracked field clocks, and the row HLC is the safest answer available: it is
 * an upper bound on when the field could have been written, so an older
 * operation cannot resurrect a value that a newer one replaced.
 */
function versionOf(row: MergeableRow, field: string): string | undefined {
  const recorded = row.field_hlc[field];
  if (recorded !== undefined) {
    return recorded;
  }
  return field in row ? row.hlc : undefined;
}

/**
 * Merge one operation into the row it targets.
 *
 * `existing` is `undefined` when the row has never been seen — the normal case
 * for a create, and also what happens when operations arrive out of order and
 * an update lands before the create. The update is applied anyway, building a
 * partial row that the create later completes: the create's fields carry an
 * older HLC, so they fill in fields nobody newer has written and leave the
 * rest alone. That is why this merges per field rather than rejecting
 * operations for rows it does not know.
 */
export function applyOperation(
  existing: MergeableRow | undefined,
  operation: Operation,
): MergeResult {
  const incoming: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(operation.changed_fields)) {
    if (!PROTECTED_FIELDS.has(key)) {
      incoming[key] = value;
    }
  }

  if (existing === undefined) {
    const clocks: Record<string, string> = {};
    for (const key of Object.keys(incoming)) {
      clocks[key] = operation.hlc;
    }
    return {
      row: { ...incoming, id: operation.row_id, hlc: operation.hlc, field_hlc: clocks },
      outcome: 'created',
    };
  }

  const fields: Record<string, unknown> = {};
  const clocks: Record<string, string> = { ...existing.field_hlc };
  let seenBefore = true;

  for (const [key, value] of Object.entries(incoming)) {
    const current = versionOf(existing, key);
    if (current === undefined || isNewer(operation.hlc, current)) {
      fields[key] = value;
      clocks[key] = operation.hlc;
    } else if (current !== operation.hlc) {
      // Some *other*, newer write owns this field — so this is a genuinely
      // older operation rather than a replay of one already applied.
      seenBefore = false;
    }
  }

  if (Object.keys(fields).length === 0) {
    return {
      row: null,
      outcome: seenBefore ? 'ignored-duplicate' : 'ignored-older',
    };
  }

  return {
    row: {
      ...existing,
      ...fields,
      id: existing.id,
      // The row's version is the highest HLC it has ever been written by, so a
      // late older operation updates a field without winding the row back.
      hlc: isNewer(operation.hlc, existing.hlc) ? operation.hlc : existing.hlc,
      field_hlc: clocks,
    },
    outcome: 'updated',
  };
}

/**
 * Apply a batch to an in-memory map of rows, for the pull path and for tests.
 */
export function applyOperations(
  rows: ReadonlyMap<string, MergeableRow>,
  operations: readonly Operation[],
): Map<string, MergeableRow> {
  const next = new Map(rows);
  for (const operation of operations) {
    const result = applyOperation(next.get(operation.row_id), operation);
    if (result.row !== null) {
      next.set(operation.row_id, result.row);
    }
  }
  return next;
}

/** Operations grouped by the table they target, for batched writes. */
export function groupByTable(operations: readonly Operation[]): Map<SyncedTable, Operation[]> {
  const byTable = new Map<SyncedTable, Operation[]>();
  for (const operation of operations) {
    const list = byTable.get(operation.table);
    if (list === undefined) {
      byTable.set(operation.table, [operation]);
    } else {
      list.push(operation);
    }
  }
  return byTable;
}
