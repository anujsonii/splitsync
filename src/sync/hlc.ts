/**
 * Hybrid Logical Clock (HLC).
 *
 * ## The problem it solves
 *
 * Two phones edit the same expense while both are offline. When they sync, we
 * need to decide which edit wins — per field. Wall-clock time alone cannot do
 * it: phone clocks disagree, drift, and jump when the user changes the time
 * zone, so a device with a fast clock would win every conflict forever. A pure
 * logical clock (Lamport) fixes ordering but loses any relation to real time,
 * so "most recent edit" would stop matching what the user saw happen.
 *
 * An HLC is the hybrid: a physical millisecond component that tracks wall time
 * as closely as the devices allow, plus a counter that breaks ties and
 * preserves causality when events happen inside the same millisecond or when a
 * remote clock is ahead of ours.
 *
 * ## Guarantees
 *
 * - If event A causally precedes B, then `compareHlc(A, B) < 0`.
 * - Timestamps from one device are strictly increasing, even within a
 *   millisecond and even if the device clock steps backwards.
 * - Encoded timestamps sort lexicographically in exactly the same order as
 *   {@link compareHlc}, so IndexedDB and Postgres can order by the raw string
 *   without parsing it.
 * - Ties between concurrent events are broken by `nodeId` (the device id), so
 *   every device independently reaches the *same* winner. That determinism is
 *   what makes the Phase 5 merge converge.
 */

/** The parts of a timestamp. Immutable: every operation returns a new state. */
export interface HlcState {
  /** Physical time component, in milliseconds since the Unix epoch. */
  readonly millis: number;
  /** Logical counter, reset to 0 whenever `millis` advances. */
  readonly counter: number;
  /** Device id. Ties break on this, so it must be unique per device. */
  readonly nodeId: string;
}

/**
 * Counter ceiling. Overflow means ~65k events inside one millisecond, which in
 * this app means a bug (a runaway loop), not legitimate traffic — so it throws
 * rather than silently wrapping and breaking monotonicity.
 */
export const MAX_COUNTER = 65_535;

/**
 * Reject remote timestamps more than this far ahead of our own clock.
 *
 * Without the guard, one device with a badly wrong clock (say, set to 2049)
 * would drag every other device's HLC forward to 2049 permanently, and no
 * later edit could ever win a conflict against it.
 */
export const MAX_DRIFT_MS = 60_000;

/** Digits reserved for the physical component — good past the year 33000. */
const MILLIS_DIGITS = 15;
/** Digits reserved for the counter; `MAX_COUNTER` is 5 digits. */
const COUNTER_DIGITS = 5;
/**
 * Field separator. Deliberately not "-": device ids are UUIDs, which contain
 * hyphens, and the nodeId is the last field. ":" sorts above every digit, so
 * fixed-width fields still order lexicographically.
 */
const SEPARATOR = ':';

export class HlcError extends Error {
  override readonly name = 'HlcError';
}

function assertValidNodeId(nodeId: string): void {
  if (nodeId.length === 0) {
    throw new HlcError('nodeId must not be empty');
  }
  if (nodeId.includes(SEPARATOR)) {
    throw new HlcError(
      `nodeId must not contain "${SEPARATOR}" — it is the encoding separator (got "${nodeId}")`,
    );
  }
}

/** Build the zero timestamp for a device. */
export function initialHlc(nodeId: string): HlcState {
  assertValidNodeId(nodeId);
  return { millis: 0, counter: 0, nodeId };
}

/**
 * Encode to a sortable string: `000001734567890123:00000:<nodeId>`.
 *
 * Fixed-width zero-padded fields are the whole trick — they make
 * `a < b` on the strings agree with {@link compareHlc}, so the database can
 * index and order timestamps directly.
 */
export function encodeHlc(state: HlcState): string {
  assertValidNodeId(state.nodeId);
  if (!Number.isInteger(state.millis) || state.millis < 0) {
    throw new HlcError(`millis must be a non-negative integer, got ${String(state.millis)}`);
  }
  if (!Number.isInteger(state.counter) || state.counter < 0 || state.counter > MAX_COUNTER) {
    throw new HlcError(`counter out of range: ${String(state.counter)}`);
  }
  const millis = String(state.millis).padStart(MILLIS_DIGITS, '0');
  if (millis.length > MILLIS_DIGITS) {
    throw new HlcError(`millis too large to encode: ${String(state.millis)}`);
  }
  const counter = String(state.counter).padStart(COUNTER_DIGITS, '0');
  return `${millis}${SEPARATOR}${counter}${SEPARATOR}${state.nodeId}`;
}

/** Parse an encoded timestamp. Throws on anything malformed. */
export function decodeHlc(encoded: string): HlcState {
  const first = encoded.indexOf(SEPARATOR);
  const second = encoded.indexOf(SEPARATOR, first + 1);
  if (first !== MILLIS_DIGITS || second !== MILLIS_DIGITS + 1 + COUNTER_DIGITS) {
    throw new HlcError(`Malformed HLC: "${encoded}"`);
  }
  const millisText = encoded.slice(0, first);
  const counterText = encoded.slice(first + 1, second);
  const nodeId = encoded.slice(second + 1);

  if (!/^\d+$/.test(millisText) || !/^\d+$/.test(counterText)) {
    throw new HlcError(`Malformed HLC: "${encoded}"`);
  }
  const millis = Number.parseInt(millisText, 10);
  const counter = Number.parseInt(counterText, 10);
  if (counter > MAX_COUNTER) {
    throw new HlcError(`Counter out of range in "${encoded}"`);
  }
  assertValidNodeId(nodeId);
  return { millis, counter, nodeId };
}

/**
 * Total order over timestamps: physical time, then counter, then device id.
 *
 * Returns <0, 0 or >0, so it can be handed straight to `Array.prototype.sort`.
 */
export function compareHlc(a: HlcState, b: HlcState): number {
  if (a.millis !== b.millis) {
    return a.millis - b.millis;
  }
  if (a.counter !== b.counter) {
    return a.counter - b.counter;
  }
  // Tie-break on device id so concurrent edits resolve identically everywhere.
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

/**
 * Compare encoded timestamps without decoding.
 *
 * Equivalent to `compareHlc(decodeHlc(a), decodeHlc(b))` by construction; the
 * test suite pins that equivalence.
 */
export function compareHlcStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when `candidate` should overwrite `current` under last-writer-wins. */
export function isNewer(candidate: string, current: string): boolean {
  return compareHlcStrings(candidate, current) > 0;
}

/**
 * Timestamp a local event.
 *
 * If the device clock has not advanced since the last event (or has gone
 * backwards, e.g. an NTP correction), the counter increments instead — so
 * timestamps from one device never repeat and never go backwards.
 */
export function hlcSend(state: HlcState, physicalMillis: number): HlcState {
  if (!Number.isFinite(physicalMillis) || physicalMillis < 0) {
    throw new HlcError(`Invalid physical time: ${String(physicalMillis)}`);
  }
  const now = Math.floor(physicalMillis);
  if (now > state.millis) {
    return { millis: now, counter: 0, nodeId: state.nodeId };
  }
  const counter = state.counter + 1;
  if (counter > MAX_COUNTER) {
    throw new HlcError(
      `HLC counter overflow at ${String(state.millis)}ms — more than ${String(MAX_COUNTER)} events in one millisecond`,
    );
  }
  return { millis: state.millis, counter, nodeId: state.nodeId };
}

/**
 * Merge a timestamp received from another device into the local clock.
 *
 * Afterwards the local clock is strictly ahead of both its previous value and
 * the remote one, which is what makes causality hold across devices: anything
 * this device does next is ordered after the remote event it just saw.
 */
export function hlcReceive(state: HlcState, remote: HlcState, physicalMillis: number): HlcState {
  if (!Number.isFinite(physicalMillis) || physicalMillis < 0) {
    throw new HlcError(`Invalid physical time: ${String(physicalMillis)}`);
  }
  const now = Math.floor(physicalMillis);

  if (remote.millis - now > MAX_DRIFT_MS) {
    throw new HlcError(
      `Remote clock drift too large: remote is ${String(remote.millis - now)}ms ahead ` +
        `(limit ${String(MAX_DRIFT_MS)}ms). Refusing to adopt it.`,
    );
  }

  const millis = Math.max(now, state.millis, remote.millis);

  let counter: number;
  if (millis === state.millis && millis === remote.millis) {
    // Same millisecond on both sides: continue past the furthest-along one.
    counter = Math.max(state.counter, remote.counter) + 1;
  } else if (millis === state.millis) {
    counter = state.counter + 1;
  } else if (millis === remote.millis) {
    counter = remote.counter + 1;
  } else {
    // Physical time moved past both; the counter can restart.
    counter = 0;
  }

  if (counter > MAX_COUNTER) {
    throw new HlcError(`HLC counter overflow while receiving at ${String(millis)}ms`);
  }
  return { millis, counter, nodeId: state.nodeId };
}

/** A clock that owns its state, for use by the repositories. */
export interface HlcClock {
  /** Timestamp a local write. Advances the clock. */
  readonly tick: () => string;
  /** Fold in a remote timestamp (on pull). Advances the clock. */
  readonly observe: (remote: string) => void;
  /** Current state, for persistence. */
  readonly state: () => HlcState;
}

/**
 * Create a stateful clock.
 *
 * `now` is injectable so tests can drive time deterministically rather than
 * sleeping — the entire suite runs without a single real timer.
 */
export function createHlcClock(options: {
  readonly nodeId: string;
  readonly initial?: HlcState;
  readonly now?: () => number;
}): HlcClock {
  const now = options.now ?? (() => Date.now());
  let state = options.initial ?? initialHlc(options.nodeId);
  assertValidNodeId(state.nodeId);

  return {
    tick: () => {
      state = hlcSend(state, now());
      return encodeHlc(state);
    },
    observe: (remote: string) => {
      state = hlcReceive(state, decodeHlc(remote), now());
    },
    state: () => state,
  };
}
