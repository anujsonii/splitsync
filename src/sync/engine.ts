import type { Operation, OutboxEntry } from '@/db/types';
import type { WriteContext } from '@/db/write';
import { PULL_PAGE_SIZE, applyRemoteOperations, readPullCursor } from '@/sync/apply';
import { isPoisoned, nextBackoffDelay } from '@/sync/backoff';
import { SyncTransportError, type SyncTransport } from '@/sync/transport';

/**
 * The sync engine: the loop that moves operations between this device and the
 * server, and the single source of the status the UI shows.
 *
 * ## Shape of the thing
 *
 * ```
 *   local write ─► Dexie row + outbox entry   (one transaction, see db/write.ts)
 *                        │
 *                        ▼
 *                  push, in order ─────────────────────────► operations log
 *                        │                                         │
 *   remote rows ◄── merge, field by field ◄── pull, by cursor ◄────┘
 * ```
 *
 * ## Why push comes before pull
 *
 * The server's log is the meeting point. Pushing first means that by the time
 * this device reads, its own changes are already in the stream it is reading,
 * so it observes the *merged* result rather than a view that briefly omits its
 * own work and then jumps. It also means a change is durable on the server
 * before anything can overwrite it locally.
 *
 * ## Why it polls as well as subscribing
 *
 * Realtime is a hint, not a guarantee. Websockets drop, phones sleep, and the
 * failure mode of trusting one is a device that looks connected and silently
 * stops receiving. A 30-second poll costs almost nothing and bounds how long
 * that can last.
 *
 * ## Everything here is safe to run twice
 *
 * Pushes are keyed by a client-generated `op_id`, the merge is idempotent, and
 * concurrent calls to {@link SyncEngine.syncNow} collapse into one run. Taken
 * together that means no caller — a timer, a tab waking up, a realtime event,
 * a user pressing the badge — ever has to reason about whether a sync is
 * already happening.
 */

export type SyncPhase =
  /** No transport: the app is local-only and perfectly usable. */
  | 'disabled'
  /** The browser reports no connection. Changes queue up. */
  | 'offline'
  /** A push or pull is in flight. */
  | 'syncing'
  /** Everything local has been pushed and the cursor is current. */
  | 'synced'
  /** The last attempt failed; a retry is scheduled. */
  | 'error';

export interface SyncStatus {
  readonly phase: SyncPhase;
  /** Local changes not yet confirmed by the server. */
  readonly pending: number;
  readonly lastSyncedAt: string | null;
  /** Human-readable, shown in the badge's tooltip. Null when fine. */
  readonly error: string | null;
  /**
   * True when the queue has failed often enough that it needs attention
   * rather than patience — see `isPoisoned`.
   */
  readonly stuck: boolean;
}

const INITIAL_STATUS: SyncStatus = {
  phase: 'disabled',
  pending: 0,
  lastSyncedAt: null,
  error: null,
  stuck: false,
};

export interface SyncEngineOptions {
  readonly ctx: WriteContext;
  /** Null when Supabase is not configured; the engine then does nothing. */
  readonly transport: SyncTransport | null;
  readonly isOnline?: () => boolean;
  readonly now?: () => Date;
  /** The safety-net poll. */
  readonly pollIntervalMs?: number;
  /** How long to wait after a local write before pushing, so a burst of
   * edits becomes one round trip. */
  readonly debounceMs?: number;
  readonly pushBatchSize?: number;
  readonly pullPageSize?: number;
  /** Injected so backoff jitter is deterministic in tests. */
  readonly random?: () => number;
}

export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_DEBOUNCE_MS = 400;
export const DEFAULT_PUSH_BATCH_SIZE = 200;

/** Bounds a single pull so a bug on either side cannot spin forever. */
const MAX_PULL_PAGES = 1_000;

/** Strip the local bookkeeping: the server stores operations, not attempts. */
function toOperation(entry: OutboxEntry): Operation {
  return {
    op_id: entry.op_id,
    table: entry.table,
    row_id: entry.row_id,
    changed_fields: entry.changed_fields,
    hlc: entry.hlc,
    device_id: entry.device_id,
    user_id: entry.user_id,
    group_id: entry.group_id,
    created_at: entry.created_at,
  };
}

function describeError(error: unknown): string {
  if (error instanceof SyncTransportError || error instanceof Error) {
    return error.message;
  }
  return 'Sync failed for an unknown reason';
}

export class SyncEngine {
  private readonly ctx: WriteContext;
  private readonly transport: SyncTransport | null;
  private readonly isOnline: () => boolean;
  private readonly now: () => Date;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly pushBatchSize: number;
  private readonly pullPageSize: number;
  private readonly random: () => number;

  private status: SyncStatus = INITIAL_STATUS;
  private readonly listeners = new Set<(status: SyncStatus) => void>();

  /** The run in flight, so concurrent callers join it instead of racing. */
  private inFlight: Promise<void> | null = null;
  /** Set when a trigger fires mid-run: the engine syncs once more after. */
  private rerunRequested = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeTransport: (() => void) | null = null;
  private readonly windowListeners: Array<[string, () => void]> = [];
  private started = false;

  constructor(options: SyncEngineOptions) {
    this.ctx = options.ctx;
    this.transport = options.transport;
    this.isOnline = options.isOnline ?? (() => globalThis.navigator?.onLine !== false);
    this.now = options.now ?? (() => new Date());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.pushBatchSize = options.pushBatchSize ?? DEFAULT_PUSH_BATCH_SIZE;
    this.pullPageSize = options.pullPageSize ?? PULL_PAGE_SIZE;
    this.random = options.random ?? Math.random;
  }

  // -- status -------------------------------------------------------------

  getStatus(): SyncStatus {
    return this.status;
  }

  /** Subscribe to status changes. Returns an unsubscribe function. */
  subscribe(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    const next = { ...this.status, ...patch };
    // Compared field by field so React subscribers are not re-rendered by a
    // status that is equal to the one they already hold.
    if (
      next.phase === this.status.phase &&
      next.pending === this.status.pending &&
      next.lastSyncedAt === this.status.lastSyncedAt &&
      next.error === this.status.error &&
      next.stuck === this.status.stuck
    ) {
      return;
    }
    this.status = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  /** Recount the outbox and publish it, without syncing. */
  async refreshPending(): Promise<number> {
    const pending = await this.countPending();
    this.setStatus({ pending });
    return pending;
  }

  /**
   * Count the outbox, tolerating a database that has gone away.
   *
   * Dexie rejects everything once its connection closes, which happens
   * routinely while a tab is being torn down — and a sync triggered by a timer
   * a moment earlier is still in flight when it does. Reporting the last known
   * count there is right: the engine is about to stop existing, and turning a
   * teardown race into an unhandled rejection would surface to the user as a
   * crashed tab.
   */
  private async countPending(): Promise<number> {
    try {
      return await this.ctx.db.outbox.count();
    } catch {
      return this.status.pending;
    }
  }

  /**
   * Start a sync with no caller to report to.
   *
   * Every background trigger — the poll, the online event, a realtime hint,
   * the queued re-run — goes through here. They have nobody to return a
   * rejection to, so it is recorded in the status instead of escaping as an
   * unhandled rejection.
   */
  private fireAndForget(): void {
    void this.syncNow().catch((error: unknown) => {
      this.setStatus({ phase: 'error', error: describeError(error) });
    });
  }

  // -- lifecycle ----------------------------------------------------------

  /**
   * Begin syncing: an immediate catch-up, then the poll, the online/offline
   * listeners, and the realtime subscription.
   */
  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;

    if (this.transport === null) {
      this.setStatus({ phase: 'disabled' });
      void this.refreshPending();
      return;
    }

    const online = () => {
      // Coming back online is the single most valuable trigger there is: it is
      // the moment a week of queued changes can finally leave the device.
      this.requestSync(0);
    };

    const offline = () => {
      this.setStatus({ phase: 'offline' });
    };
    const visible = () => {
      if (globalThis.document?.visibilityState === 'visible') {
        this.requestSync(0);
      }
    };

    for (const [event, handler] of [
      ['online', online],
      ['offline', offline],
      ['visibilitychange', visible],
    ] as const) {
      globalThis.addEventListener?.(event, handler);
      this.windowListeners.push([event, handler]);
    }

    this.pollTimer = setInterval(() => {
      this.requestSync(0);
    }, this.pollIntervalMs);

    if (this.transport.subscribe !== undefined) {
      this.unsubscribeTransport = this.transport.subscribe(() => {
        // Debounced: a batch of operations from one remote push arrives as a
        // burst of events, and they should produce one pull, not twenty.
        this.requestSync(this.debounceMs);
      });
    }

    this.fireAndForget();
  }

  stop(): void {
    this.started = false;
    // Drop any re-run the in-flight pass would otherwise start on its way out.
    this.rerunRequested = false;
    for (const [event, handler] of this.windowListeners) {
      globalThis.removeEventListener?.(event, handler);
    }
    this.windowListeners.length = 0;

    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of [this.debounceTimer, this.retryTimer]) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    this.debounceTimer = null;
    this.retryTimer = null;

    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
  }

  /** Called by the UI after a local write. Debounced. */
  notifyLocalWrite(): void {
    void this.refreshPending();
    this.requestSync(this.debounceMs);
  }

  /** Schedule a sync, collapsing anything already scheduled. */
  requestSync(delayMs: number): void {
    if (this.transport === null) {
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    if (delayMs <= 0) {
      this.debounceTimer = null;
      this.fireAndForget();
      return;
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.fireAndForget();
    }, delayMs);
  }

  // -- the sync run -------------------------------------------------------

  /**
   * Push then pull, once.
   *
   * Calling this while a run is in progress does not start a second one: the
   * caller joins the run already happening, and one more run is queued after
   * it so no trigger is ever simply dropped.
   */
  async syncNow(): Promise<void> {
    if (this.transport === null) {
      this.setStatus({ phase: 'disabled' });
      await this.refreshPending();
      return;
    }

    if (this.inFlight !== null) {
      this.rerunRequested = true;
      return this.inFlight;
    }

    const run = this.runOnce().finally(() => {
      this.inFlight = null;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.fireAndForget();
      }
    });
    this.inFlight = run;
    return run;
  }

  private async runOnce(): Promise<void> {
    const transport = this.transport;
    if (transport === null) {
      return;
    }

    if (!this.isOnline()) {
      this.setStatus({ phase: 'offline', pending: await this.countPending() });
      return;
    }

    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    this.setStatus({ phase: 'syncing', error: null });

    try {
      await this.pushOutbox(transport);
      await this.pullRemote(transport);
      this.setStatus({
        phase: 'synced',
        pending: await this.countPending(),
        lastSyncedAt: this.now().toISOString(),
        error: null,
        stuck: false,
      });
    } catch (error) {
      await this.handleFailure(error);
    }
  }

  private async handleFailure(error: unknown): Promise<void> {
    const pending = await this.countPending();
    const worstAttempts = await this.worstAttempts();
    const stuck = isPoisoned(worstAttempts);

    this.setStatus({
      // An unreachable server while the browser believes it is online still
      // means "not syncing"; calling that offline is the honest description
      // for the user, who cannot act on the distinction.
      phase: 'error',
      pending,
      error: describeError(error),
      stuck,
    });

    const delay = nextBackoffDelay(worstAttempts, { random: this.random });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.fireAndForget();
    }, delay);
  }

  private async worstAttempts(): Promise<number> {
    const head = await this.ctx.db.outbox.orderBy('seq').first();
    return head?.attempts ?? 0;
  }

  // -- push ---------------------------------------------------------------

  /**
   * Drain the outbox in strict insertion order.
   *
   * Entries are removed **only after the server confirms them**. If the
   * confirmation is lost in flight, the next run re-pushes and the server
   * deduplicates on `op_id` — losing a response therefore costs one redundant
   * request, never a change.
   */
  private async pushOutbox(transport: SyncTransport): Promise<void> {
    for (;;) {
      const batch = await this.ctx.db.outbox.orderBy('seq').limit(this.pushBatchSize).toArray();
      if (batch.length === 0) {
        return;
      }

      let accepted: readonly string[];
      try {
        accepted = await transport.push(batch.map(toOperation));
      } catch (error) {
        await this.recordAttempt(batch, describeError(error));
        throw error;
      }

      const confirmed = new Set(accepted);
      const done = batch.filter((entry) => confirmed.has(entry.op_id)).map((e) => e.op_id);
      if (done.length > 0) {
        await this.ctx.db.outbox.where('op_id').anyOf(done).delete();
      }

      if (done.length < batch.length) {
        // The server took some but not all. Count it as a failure so the rest
        // is retried with backoff rather than in a tight loop.
        const rest = batch.filter((entry) => !confirmed.has(entry.op_id));
        await this.recordAttempt(rest, 'The server accepted only part of the batch');
        throw new SyncTransportError('The server accepted only part of the batch');
      }

      this.setStatus({ pending: await this.countPending() });
    }
  }

  /** Note a failed attempt on each entry, so backoff can grow and the reason
   * can be shown. */
  private async recordAttempt(entries: readonly OutboxEntry[], message: string): Promise<void> {
    await this.ctx.db.transaction('rw', this.ctx.db.outbox, async () => {
      for (const entry of entries) {
        if (entry.seq === undefined) {
          continue;
        }
        await this.ctx.db.outbox.update(entry.seq, {
          attempts: entry.attempts + 1,
          last_error: message,
        });
      }
    });
  }

  // -- pull ---------------------------------------------------------------

  /** Walk the server log from this device's cursor until it is caught up. */
  private async pullRemote(transport: SyncTransport): Promise<void> {
    let cursor = await readPullCursor(this.ctx);

    for (let page = 0; page < MAX_PULL_PAGES; page += 1) {
      const result = await transport.pull(cursor, this.pullPageSize);
      if (result.operations.length > 0) {
        await applyRemoteOperations(this.ctx, result.operations, result.cursor);
      }
      cursor = result.cursor;
      if (!result.hasMore) {
        return;
      }
    }
  }
}
