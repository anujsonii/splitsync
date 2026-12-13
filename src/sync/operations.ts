import { newId } from '@/lib/ids';
import type { Operation, SyncedTable } from '@/db/types';

/**
 * Building operations from row changes.
 *
 * Every local write produces an operation describing *only what changed*. That
 * is what makes the Phase 5 merge field-level: if Asha edits an expense's
 * amount offline while Ravi edits its description, the two operations touch
 * disjoint fields and both survive. Shipping whole rows instead would make one
 * of them silently lose their edit.
 *
 * Kept pure and free of Dexie so it can be unit-tested directly and reused by
 * the pull path, which applies operations coming the other way.
 */

/**
 * Fields never included in `changed_fields`.
 *
 * `id` is redundant with `row_id`, and `hlc` is carried by the operation
 * itself — including them would let a malformed operation rewrite a row's
 * identity or its version. `field_hlc` is *derived* state: each receiver
 * rebuilds it from the operations it has applied, so shipping it would both
 * waste space and let one device overwrite another's version bookkeeping.
 */
const EXCLUDED_FIELDS: ReadonlySet<string> = new Set(['id', 'hlc', 'field_hlc']);

/**
 * Shallow diff of two rows.
 *
 * `before === undefined` means the row is new, so every defined field is
 * "changed". Comparison is `Object.is`, which is correct here because the row
 * model is deliberately flat — no nested objects to deep-compare.
 */
export function diffFields(
  before: Readonly<Record<string, unknown>> | undefined,
  after: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after)) {
    if (EXCLUDED_FIELDS.has(key) || value === undefined) {
      continue;
    }
    if (before === undefined || !Object.is(before[key], value)) {
      changed[key] = value;
    }
  }
  return changed;
}

export interface BuildOperationArgs {
  readonly table: SyncedTable;
  readonly rowId: string;
  readonly changedFields: Readonly<Record<string, unknown>>;
  readonly hlc: string;
  readonly deviceId: string;
  readonly userId: string;
  /**
   * The group this row belongs to. The server authorises pushes by group
   * membership, so an operation without one can only be a `users` row.
   */
  readonly groupId: string | null;
  readonly now?: () => Date;
}

export function buildOperation({
  table,
  rowId,
  changedFields,
  hlc,
  deviceId,
  userId,
  groupId,
  now = () => new Date(),
}: BuildOperationArgs): Operation {
  return {
    // The op id is generated client-side and is the server's idempotency key:
    // re-pushing an operation after a dropped response is a no-op, not a
    // duplicate.
    op_id: newId(),
    table,
    row_id: rowId,
    changed_fields: changedFields,
    hlc,
    device_id: deviceId,
    user_id: userId,
    group_id: groupId,
    created_at: now().toISOString(),
  };
}

/** True when an operation would change nothing, so it need not be queued. */
export function isEmptyOperation(changedFields: Readonly<Record<string, unknown>>): boolean {
  return Object.keys(changedFields).length === 0;
}
