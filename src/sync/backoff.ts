/**
 * Retry timing for failed pushes.
 *
 * Kept as a pure function so the policy can be unit-tested, and so the engine
 * can compute "when do I next try" without owning the arithmetic.
 */

export const BASE_DELAY_MS = 1_000;

/**
 * The ceiling. Capped at a minute because the engine also syncs on a 30s
 * interval and whenever the browser comes back online: an unbounded backoff
 * would leave a device that failed a few times appearing stuck long after the
 * network recovered.
 */
export const MAX_DELAY_MS = 60_000;

/**
 * After this many consecutive failures an operation is *parked* rather than
 * retried: see {@link isPoisoned}.
 */
export const POISON_THRESHOLD = 8;

export interface BackoffOptions {
  /**
   * Fraction of the delay to randomise, 0–1. Jitter matters here: without it,
   * every device that lost connectivity at the same moment — which is what
   * happens when a server restarts — retries in lockstep and hammers it back
   * down.
   */
  readonly jitter?: number;
  /** Injected in tests; defaults to `Math.random`. */
  readonly random?: () => number;
}

/**
 * Delay before retry number `attempts` (0 = the first retry).
 *
 * Exponential, capped, then jittered downward from the cap so the result is
 * never longer than {@link MAX_DELAY_MS}.
 */
export function nextBackoffDelay(attempts: number, options: BackoffOptions = {}): number {
  const { jitter = 0.25, random = Math.random } = options;
  const safeAttempts = Math.max(0, Math.floor(attempts));

  // 2 ** 30 ms is already ~12 days, so clamp the exponent before it overflows
  // into Infinity and makes the arithmetic below meaningless.
  const exponent = Math.min(safeAttempts, 30);
  const uncapped = BASE_DELAY_MS * 2 ** exponent;
  const capped = Math.min(uncapped, MAX_DELAY_MS);

  if (jitter <= 0) {
    return capped;
  }
  const spread = capped * Math.min(jitter, 1);
  return Math.round(capped - spread * random());
}

/**
 * Has this operation failed so often that the user should be told?
 *
 * The outbox is pushed in **strict order**, and the engine stops at the first
 * failure rather than skipping past it. That is not laziness: the server
 * materialises rows as well as logging operations, and those rows have foreign
 * keys, so a membership that overtook the creation of its own group would be
 * rejected. Causal order is already encoded in the queue order, so keeping it
 * is free.
 *
 * The cost is that one permanently unacceptable operation blocks everything
 * behind it. Rather than discard it — silent data loss, and the one outcome an
 * offline-first app must never produce — the engine keeps retrying but, past
 * this many attempts, reports the queue as stuck so the problem is visible
 * instead of invisible.
 */
export function isPoisoned(attempts: number): boolean {
  return attempts >= POISON_THRESHOLD;
}
