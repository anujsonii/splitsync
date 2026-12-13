import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { Operation, SyncedTable } from '@/db/types';
import { SYNCED_TABLES } from '@/db/types';
import { SyncTransportError, type PullPage, type SyncTransport } from '@/sync/transport';

/**
 * The Supabase implementation of {@link SyncTransport}.
 *
 * It is deliberately thin. All it does is move operation rows in and out of
 * one append-only table; the merge, the retry policy and the ordering all live
 * above it, where they can be tested without a network. The only knowledge
 * encoded here is the shape of the `operations` table and the fact that its
 * `seq` column is the pull cursor.
 *
 * Note what is *not* here: nothing writes to `expenses`, `groups` or any other
 * materialised table. A trigger on `operations` does that, so the merge has a
 * single writer and concurrent pushes cannot clobber each other. See
 * `supabase/migrations/20261213090200_materialise_operations.sql`.
 */

/** The row shape of `public.operations`, as the client sees it. */
interface OperationRow {
  readonly op_id: string;
  readonly table_name: string;
  readonly row_id: string;
  readonly changed_fields: Record<string, unknown>;
  readonly hlc: string;
  readonly device_id: string;
  readonly user_id: string;
  readonly group_id: string | null;
  readonly created_at: string;
  readonly seq: number;
}

const SYNCED_TABLE_NAMES: ReadonlySet<string> = new Set(SYNCED_TABLES);

function isSyncedTable(value: string): value is SyncedTable {
  return SYNCED_TABLE_NAMES.has(value);
}

/**
 * `table` is `table_name` on the server.
 *
 * Renamed because `table` is a reserved word in enough SQL contexts to be a
 * nuisance, and the client model reads better without the suffix.
 */
function toRow(operation: Operation): Omit<OperationRow, 'seq'> {
  return {
    op_id: operation.op_id,
    table_name: operation.table,
    row_id: operation.row_id,
    changed_fields: { ...operation.changed_fields },
    hlc: operation.hlc,
    device_id: operation.device_id,
    user_id: operation.user_id,
    group_id: operation.group_id,
    created_at: operation.created_at,
  };
}

/**
 * Rows the client cannot interpret are skipped rather than thrown on.
 *
 * A newer version of the app may log operations for a table this build does
 * not know about. Refusing the whole page would wedge the cursor and stop the
 * device syncing anything at all — far worse than ignoring one row, which the
 * next upgrade will pick up anyway, because the log is append-only and the
 * cursor can be rewound.
 */
function fromRow(row: OperationRow): Operation | null {
  if (!isSyncedTable(row.table_name)) {
    return null;
  }
  return {
    op_id: row.op_id,
    table: row.table_name,
    row_id: row.row_id,
    changed_fields: row.changed_fields,
    hlc: row.hlc,
    device_id: row.device_id,
    user_id: row.user_id,
    group_id: row.group_id,
    created_at: row.created_at,
  };
}

/**
 * Postgres error codes that will never succeed on retry.
 *
 * Retrying these forever would wedge the outbox behind an operation the server
 * is never going to accept, and hide the real problem behind a spinner.
 */
const PERMANENT_CODES: ReadonlySet<string> = new Set([
  '42501', // insufficient privilege — an RLS policy refused it
  '23503', // foreign key violation
  '23514', // check constraint violation
  '22P02', // invalid text representation
]);

function toTransportError(
  error: { message: string; code?: string; details?: string | null },
  what: string,
): SyncTransportError {
  const retryable = error.code === undefined || !PERMANENT_CODES.has(error.code);
  const suffix = error.code === undefined ? '' : ` (${error.code})`;
  return new SyncTransportError(`${what}: ${error.message}${suffix}`, { retryable });
}

export class SupabaseTransport implements SyncTransport {
  readonly name = 'supabase';

  private readonly client: SupabaseClient;
  private channel: RealtimeChannel | null = null;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  async push(operations: readonly Operation[]): Promise<readonly string[]> {
    if (operations.length === 0) {
      return [];
    }

    // `ignoreDuplicates` is what makes the push idempotent: `op_id` is the
    // primary key and was generated on this device, so re-sending an
    // operation whose response was lost is accepted as a no-op rather than
    // failing the whole batch on a duplicate key.
    const { error } = await this.client
      .from('operations')
      .upsert(operations.map(toRow), { onConflict: 'op_id', ignoreDuplicates: true });

    if (error !== null) {
      throw toTransportError(error, 'Could not send changes');
    }

    // The insert either applied in full or raised, so everything sent is now
    // durable. Returning the ids keeps the contract honest for transports that
    // can accept a batch partially.
    return operations.map((operation) => operation.op_id);
  }

  async pull(cursor: string | null, limit: number): Promise<PullPage> {
    const after = cursor === null ? 0 : Number.parseInt(cursor, 10);
    const from = Number.isFinite(after) ? after : 0;

    // Ordered by `seq`, the server's own insertion counter. Ordering by `hlc`
    // or `created_at` instead would be wrong: both come from the client, so a
    // device with a skewed clock could insert an operation that sorts *before*
    // the cursor and would then never be delivered to anybody.
    const { data, error } = await this.client
      .from('operations')
      .select('*')
      .gt('seq', from)
      .order('seq', { ascending: true })
      .limit(limit);

    if (error !== null) {
      throw toTransportError(error, 'Could not fetch changes');
    }

    const rows = (data ?? []) as OperationRow[];
    const operations: Operation[] = [];
    for (const row of rows) {
      const operation = fromRow(row);
      if (operation !== null) {
        operations.push(operation);
      }
    }

    // The cursor advances past every row *read*, including any that were
    // skipped as unrecognised — otherwise the next pull would fetch them
    // again and make no progress.
    const lastSeq = rows.at(-1)?.seq;
    return {
      operations,
      cursor: lastSeq === undefined ? cursor : String(lastSeq),
      hasMore: rows.length === limit,
    };
  }

  /**
   * Realtime on `operations` only.
   *
   * The materialised tables are derived, so subscribing to them would deliver
   * the same change twice. The payload is ignored on purpose — it is treated
   * as a doorbell, and the engine then pulls by cursor. That way a missed or
   * out-of-order event costs nothing: the cursor walk is the source of truth
   * and realtime only decides *when* it runs.
   */
  subscribe(onChange: () => void): () => void {
    this.channel = this.client
      .channel('splitsync-operations')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'operations' }, () => {
        onChange();
      })
      .subscribe();

    return () => {
      if (this.channel !== null) {
        void this.client.removeChannel(this.channel);
        this.channel = null;
      }
    };
  }
}
