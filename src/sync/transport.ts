import type { Operation } from '@/db/types';

/**
 * The network boundary.
 *
 * Everything above this interface — the outbox, the merge, the retry policy,
 * the status the UI shows — is pure logic over a local database and knows
 * nothing about Supabase. That is deliberate: the sync engine is the part most
 * likely to be wrong in ways that only appear days later on someone else's
 * phone, so it has to be testable without a network. {@link MemoryTransport}
 * below is what the engine tests run against, and it is a complete stand-in
 * for the server, down to delivering operations out of order.
 *
 * The contract is narrow on purpose:
 *
 * - **push** is idempotent. The server keys on `op_id`, which the client
 *   generated, so re-pushing after a response was lost is a no-op rather than
 *   a duplicate.
 * - **pull** is a cursor walk over an append-only log. The cursor is opaque to
 *   the engine; only the transport knows it is a sequence number.
 * - **subscribe** is an optional hint that something changed. It is never the
 *   only way data arrives — the engine also polls — because a dropped
 *   websocket must not mean a device silently stops syncing.
 */

/** Raised when a transport cannot reach the server. Retryable. */
export class SyncTransportError extends Error {
  /**
   * Whether retrying could plausibly succeed. A dropped connection: yes. A
   * row the server rejected as invalid: no, and retrying it forever would
   * wedge the outbox behind an operation that can never land.
   */
  readonly retryable: boolean;

  constructor(message: string, options?: { retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SyncTransportError';
    this.retryable = options?.retryable ?? true;
  }
}

export interface PullPage {
  readonly operations: readonly Operation[];
  /** Pass to the next `pull` call. Null when nothing has ever been pulled. */
  readonly cursor: string | null;
  /** True when the server has more waiting; the engine keeps walking. */
  readonly hasMore: boolean;
}

export interface SyncTransport {
  /** For log messages and the "not configured" status. */
  readonly name: string;

  /**
   * Append operations to the server log.
   *
   * Resolves with the op ids the server has durably accepted — which the
   * engine then, and only then, removes from the outbox. Returning the ids
   * rather than void lets a transport accept a batch partially.
   */
  push(operations: readonly Operation[]): Promise<readonly string[]>;

  /** Read the next page of operations after `cursor`. */
  pull(cursor: string | null, limit: number): Promise<PullPage>;

  /** Subscribe to change hints. Returns an unsubscribe function. */
  subscribe?(onChange: () => void): () => void;
}

/**
 * An in-memory server, shared by as many simulated devices as a test needs.
 *
 * Two engines pointed at one of these behave like two phones talking to the
 * same Supabase project, which is the only way to test convergence end to end
 * rather than merely testing the merge function in isolation.
 */
export class MemoryTransport implements SyncTransport {
  readonly name = 'memory';

  /** The append-only log. Index + 1 is the sequence number, as in Postgres. */
  private readonly log: Operation[] = [];

  /** Op ids already accepted, so a re-push is a no-op. */
  private readonly seen = new Set<string>();

  private readonly listeners = new Set<() => void>();

  /** Set by a test to make the next call fail, as a flaky network would. */
  failNextPush: SyncTransportError | null = null;
  failNextPull: SyncTransportError | null = null;

  /** Counters, so tests can assert that retries actually backed off. */
  pushCalls = 0;
  pullCalls = 0;

  push(operations: readonly Operation[]): Promise<readonly string[]> {
    this.pushCalls += 1;
    const failure = this.failNextPush;
    if (failure !== null) {
      this.failNextPush = null;
      return Promise.reject(failure);
    }

    const accepted: string[] = [];
    for (const operation of operations) {
      accepted.push(operation.op_id);
      if (this.seen.has(operation.op_id)) {
        continue; // Idempotent: this one is already in the log.
      }
      this.seen.add(operation.op_id);
      this.log.push(operation);
    }

    for (const listener of this.listeners) {
      listener();
    }
    return Promise.resolve(accepted);
  }

  pull(cursor: string | null, limit: number): Promise<PullPage> {
    this.pullCalls += 1;
    const failure = this.failNextPull;
    if (failure !== null) {
      this.failNextPull = null;
      return Promise.reject(failure);
    }

    const from = cursor === null ? 0 : Number.parseInt(cursor, 10);
    const slice = this.log.slice(from, from + limit);
    const next = from + slice.length;
    return Promise.resolve({
      operations: slice,
      cursor: next === 0 ? null : String(next),
      hasMore: next < this.log.length,
    });
  }

  subscribe(onChange: () => void): () => void {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }

  /** Everything the server holds, for assertions. */
  operations(): readonly Operation[] {
    return [...this.log];
  }
}
