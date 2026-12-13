import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseTransport } from '@/sync/supabase-transport';
import { SyncTransportError } from '@/sync/transport';
import type { Operation } from '@/db/types';

/**
 * The transport is thin — the merge and the retry policy live above it — so
 * these tests cover only what is genuinely its own: translating between the
 * client's operation shape and the `operations` table, and deciding what the
 * next cursor is. Both have traps that would be invisible until a device
 * stopped syncing days later.
 */

interface PostgrestError {
  readonly message: string;
  readonly code: string;
}

/** The smallest stub that satisfies the two query chains the transport builds. */
function fakeClient(options: {
  rows?: readonly Record<string, unknown>[];
  selectError?: PostgrestError;
  upsertError?: PostgrestError;
  onUpsert?: (rows: readonly Record<string, unknown>[]) => void;
  onFilter?: (seq: number, limit: number) => void;
}): SupabaseClient {
  const query = {
    select: () => query,
    gt: (_column: string, value: number) => {
      lastSeq = value;
      return query;
    },
    order: () => query,
    limit: (value: number) => {
      options.onFilter?.(lastSeq, value);
      return Promise.resolve({
        data: options.selectError === undefined ? (options.rows ?? []) : null,
        error: options.selectError ?? null,
      });
    },
  };
  let lastSeq = 0;

  return {
    from: () => ({
      ...query,
      upsert: (rows: readonly Record<string, unknown>[]) => {
        options.onUpsert?.(rows);
        return Promise.resolve({ error: options.upsertError ?? null });
      },
    }),
  } as unknown as SupabaseClient;
}

const operation: Operation = {
  op_id: '11111111-1111-4111-8111-111111111111',
  table: 'expenses',
  row_id: '22222222-2222-4222-8222-222222222222',
  changed_fields: { description: 'Dinner' },
  hlc: '000000000001000:00000:aaa',
  device_id: 'aaa',
  user_id: '33333333-3333-4333-8333-333333333333',
  group_id: '44444444-4444-4444-8444-444444444444',
  created_at: '2026-12-13T09:00:00.000Z',
};

function serverRow(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    op_id: `op-${String(seq)}`,
    table_name: 'expenses',
    row_id: 'row-1',
    changed_fields: { description: 'Dinner' },
    hlc: `00000000000${String(1000 + seq)}:00000:aaa`,
    device_id: 'aaa',
    user_id: 'user-1',
    group_id: 'group-1',
    created_at: '2026-12-13T09:00:00.000Z',
    seq,
    ...overrides,
  };
}

describe('push', () => {
  it('renames `table` to `table_name` for the server', async () => {
    let sent: readonly Record<string, unknown>[] = [];
    const transport = new SupabaseTransport(
      fakeClient({
        onUpsert: (rows) => {
          sent = rows;
        },
      }),
    );

    await transport.push([operation]);

    expect(sent[0]).toMatchObject({ table_name: 'expenses', op_id: operation.op_id });
    expect(sent[0]).not.toHaveProperty('table');
  });

  it('sends nothing, and makes no request, for an empty batch', async () => {
    let called = false;
    const transport = new SupabaseTransport(
      fakeClient({
        onUpsert: () => {
          called = true;
        },
      }),
    );

    expect(await transport.push([])).toEqual([]);
    expect(called).toBe(false);
  });

  it('treats a refused policy as permanent, not worth retrying forever', async () => {
    const transport = new SupabaseTransport(
      fakeClient({ upsertError: { message: 'new row violates policy', code: '42501' } }),
    );

    await expect(transport.push([operation])).rejects.toThrow(SyncTransportError);
    await transport.push([operation]).catch((error: unknown) => {
      expect(error).toBeInstanceOf(SyncTransportError);
      expect((error as SyncTransportError).retryable).toBe(false);
    });
  });

  it('treats an unexplained failure as retryable', async () => {
    const transport = new SupabaseTransport(
      fakeClient({ upsertError: { message: 'fetch failed', code: '' } }),
    );

    await transport.push([operation]).catch((error: unknown) => {
      expect((error as SyncTransportError).retryable).toBe(true);
    });
  });
});

describe('pull', () => {
  it('reads from the cursor and reports the next one', async () => {
    const transport = new SupabaseTransport({
      ...fakeClient({ rows: [serverRow(7), serverRow(8)] }),
    } as SupabaseClient);

    const page = await transport.pull('6', 10);

    expect(page.operations.map((o) => o.op_id)).toEqual(['op-7', 'op-8']);
    expect(page.cursor).toBe('8');
    expect(page.hasMore).toBe(false);
  });

  it('asks for rows strictly after the cursor', async () => {
    let askedFor = -1;
    const transport = new SupabaseTransport(
      fakeClient({
        rows: [],
        onFilter: (seq) => {
          askedFor = seq;
        },
      }),
    );

    await transport.pull('42', 10);
    expect(askedFor).toBe(42);
  });

  it('starts from the beginning when there is no cursor', async () => {
    let askedFor = -1;
    const transport = new SupabaseTransport(
      fakeClient({
        rows: [],
        onFilter: (seq) => {
          askedFor = seq;
        },
      }),
    );

    await transport.pull(null, 10);
    expect(askedFor).toBe(0);
  });

  it('reports more waiting when the page came back full', async () => {
    const transport = new SupabaseTransport(fakeClient({ rows: [serverRow(1), serverRow(2)] }));
    const page = await transport.pull(null, 2);
    expect(page.hasMore).toBe(true);
  });

  it('keeps the cursor unchanged when the page is empty', async () => {
    const transport = new SupabaseTransport(fakeClient({ rows: [] }));
    const page = await transport.pull('11', 10);
    expect(page.cursor).toBe('11');
    expect(page.hasMore).toBe(false);
  });

  it('skips a row for a table it does not know, but still moves past it', async () => {
    // A newer build may log operations for a table this one has never heard
    // of. Skipping the row is fine; failing to advance the cursor past it
    // would wedge this device forever, syncing nothing at all.
    const transport = new SupabaseTransport(
      fakeClient({
        rows: [serverRow(5), serverRow(6, { table_name: 'future_table' }), serverRow(7)],
      }),
    );

    const page = await transport.pull('4', 10);

    expect(page.operations.map((o) => o.op_id)).toEqual(['op-5', 'op-7']);
    expect(page.cursor).toBe('7');
  });

  it('surfaces a read failure rather than reporting an empty page', async () => {
    // Returning an empty page here would be the dangerous failure: the engine
    // would conclude it was fully caught up and advance nothing.
    const transport = new SupabaseTransport(
      fakeClient({ selectError: { message: 'connection reset', code: '' } }),
    );

    await expect(transport.pull(null, 10)).rejects.toThrow(/connection reset/);
  });
});
