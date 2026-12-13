import { describe, expect, it } from 'vitest';
import {
  HlcError,
  MAX_COUNTER,
  MAX_DRIFT_MS,
  compareHlc,
  compareHlcStrings,
  createHlcClock,
  decodeHlc,
  encodeHlc,
  hlcReceive,
  hlcSend,
  initialHlc,
  isNewer,
  type HlcState,
} from './hlc';

const A = 'device-a';
const B = 'device-b';
const at = (millis: number, counter: number, nodeId: string): HlcState => ({
  millis,
  counter,
  nodeId,
});

describe('initialHlc()', () => {
  it('starts at zero', () => {
    expect(initialHlc(A)).toEqual({ millis: 0, counter: 0, nodeId: A });
  });

  it('rejects a nodeId containing the separator, which would break decoding', () => {
    expect(() => initialHlc('device:with:colon')).toThrow(HlcError);
    expect(() => initialHlc('')).toThrow(HlcError);
  });

  it('accepts a UUID, which is what a real device id is', () => {
    const uuid = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';
    expect(initialHlc(uuid).nodeId).toBe(uuid);
    expect(decodeHlc(encodeHlc(initialHlc(uuid))).nodeId).toBe(uuid);
  });
});

describe('encodeHlc() / decodeHlc()', () => {
  it('round-trips', () => {
    const state = at(1_734_567_890_123, 42, A);
    expect(decodeHlc(encodeHlc(state))).toEqual(state);
  });

  it('pads to a fixed width so the strings sort correctly', () => {
    expect(encodeHlc(at(1, 2, A))).toBe('000000000000001:00002:device-a');
    expect(encodeHlc(at(1_734_567_890_123, 0, A))).toBe('001734567890123:00000:device-a');
  });

  it.each([
    ['empty', ''],
    ['not padded', '123:0:device-a'],
    ['missing fields', '000000000000001'],
    ['non-numeric millis', '00000000000000x:00000:device-a'],
    ['non-numeric counter', '000000000000001:0000x:device-a'],
    ['counter above the ceiling', '000000000000001:99999:device-a'],
  ])('rejects a malformed timestamp: %s', (_label, encoded) => {
    expect(() => decodeHlc(encoded)).toThrow(HlcError);
  });

  it('rejects an out-of-range counter when encoding', () => {
    expect(() => encodeHlc(at(1, MAX_COUNTER + 1, A))).toThrow(HlcError);
    expect(() => encodeHlc(at(-1, 0, A))).toThrow(HlcError);
  });
});

describe('hlcSend()', () => {
  it('adopts the wall clock when it has advanced', () => {
    expect(hlcSend(at(1000, 7, A), 2000)).toEqual(at(2000, 0, A));
  });

  it('increments the counter within the same millisecond', () => {
    expect(hlcSend(at(1000, 0, A), 1000)).toEqual(at(1000, 1, A));
    expect(hlcSend(at(1000, 1, A), 1000)).toEqual(at(1000, 2, A));
  });

  it('stays monotonic when the device clock jumps backwards', () => {
    // An NTP correction or a user changing the time must not let a later
    // event claim an earlier timestamp.
    const before = at(5000, 0, A);
    const after = hlcSend(before, 1000);
    expect(after).toEqual(at(5000, 1, A));
    expect(compareHlc(after, before)).toBeGreaterThan(0);
  });

  it('is strictly increasing over a long burst in one millisecond', () => {
    let state = initialHlc(A);
    let previous = state;
    for (let i = 0; i < 1000; i += 1) {
      state = hlcSend(state, 1000);
      expect(compareHlc(state, previous)).toBeGreaterThan(0);
      previous = state;
    }
    // The first tick adopts the wall clock (counter 0); the other 999
    // increment it.
    expect(state.counter).toBe(999);
  });

  it('throws rather than wrapping on counter overflow', () => {
    expect(() => hlcSend(at(1000, MAX_COUNTER, A), 1000)).toThrow(/overflow/);
  });

  it('rejects an invalid physical time', () => {
    expect(() => hlcSend(initialHlc(A), Number.NaN)).toThrow(HlcError);
    expect(() => hlcSend(initialHlc(A), -1)).toThrow(HlcError);
  });
});

describe('hlcReceive()', () => {
  it('advances past a remote clock that is ahead', () => {
    const merged = hlcReceive(at(1000, 0, A), at(5000, 3, B), 1000);
    expect(merged).toEqual(at(5000, 4, A));
  });

  it('keeps its own time when the remote is behind', () => {
    const merged = hlcReceive(at(5000, 2, A), at(1000, 9, B), 5000);
    expect(merged).toEqual(at(5000, 3, A));
  });

  it('takes the larger counter when both sides are in the same millisecond', () => {
    expect(hlcReceive(at(1000, 2, A), at(1000, 7, B), 1000)).toEqual(at(1000, 8, A));
    expect(hlcReceive(at(1000, 9, A), at(1000, 4, B), 1000)).toEqual(at(1000, 10, A));
  });

  it('resets the counter when physical time has moved past both', () => {
    expect(hlcReceive(at(1000, 5, A), at(2000, 5, B), 3000)).toEqual(at(3000, 0, A));
  });

  it('never adopts the remote nodeId', () => {
    expect(hlcReceive(at(1000, 0, A), at(9000, 0, B), 1000).nodeId).toBe(A);
  });

  it('refuses a remote clock drifting far into the future', () => {
    const wayAhead = at(1000 + MAX_DRIFT_MS + 1, 0, B);
    expect(() => hlcReceive(at(1000, 0, A), wayAhead, 1000)).toThrow(/drift/);
  });

  it('accepts drift right at the limit', () => {
    const atLimit = at(1000 + MAX_DRIFT_MS, 0, B);
    expect(() => hlcReceive(at(1000, 0, A), atLimit, 1000)).not.toThrow();
  });

  it('preserves causality: anything done after receiving is ordered later', () => {
    const remote = at(5000, 3, B);
    const merged = hlcReceive(at(1000, 0, A), remote, 1000);
    const next = hlcSend(merged, 1000);
    expect(compareHlc(merged, remote)).toBeGreaterThan(0);
    expect(compareHlc(next, merged)).toBeGreaterThan(0);
  });
});

describe('compareHlc()', () => {
  it('orders by physical time, then counter, then nodeId', () => {
    expect(compareHlc(at(1000, 0, A), at(2000, 0, A))).toBeLessThan(0);
    expect(compareHlc(at(1000, 1, A), at(1000, 0, A))).toBeGreaterThan(0);
    expect(compareHlc(at(1000, 0, A), at(1000, 0, B))).toBeLessThan(0);
    expect(compareHlc(at(1000, 0, A), at(1000, 0, A))).toBe(0);
  });

  it('breaks ties deterministically, whichever side asks', () => {
    // Both devices must pick the same winner for a concurrent edit, or they
    // would converge to different values.
    const x = at(1000, 0, A);
    const y = at(1000, 0, B);
    expect(Math.sign(compareHlc(x, y))).toBe(-Math.sign(compareHlc(y, x)));
  });

  it('sorts a shuffled list into causal order', () => {
    const states = [at(2000, 0, B), at(1000, 5, A), at(1000, 0, B), at(1000, 0, A)];
    expect([...states].sort(compareHlc)).toEqual([
      at(1000, 0, A),
      at(1000, 0, B),
      at(1000, 5, A),
      at(2000, 0, B),
    ]);
  });
});

describe('compareHlcStrings()', () => {
  it('agrees with compareHlc for every pair — the property the DB index relies on', () => {
    const states = [
      at(0, 0, A),
      at(1, 0, A),
      at(1, 0, B),
      at(1, 1, A),
      at(999, 0, A),
      at(1000, MAX_COUNTER, A),
      at(1_734_567_890_123, 0, B),
    ];
    for (const left of states) {
      for (const right of states) {
        expect(Math.sign(compareHlcStrings(encodeHlc(left), encodeHlc(right)))).toBe(
          Math.sign(compareHlc(left, right)),
        );
      }
    }
  });

  it('powers isNewer()', () => {
    const older = encodeHlc(at(1000, 0, A));
    const newer = encodeHlc(at(2000, 0, A));
    expect(isNewer(newer, older)).toBe(true);
    expect(isNewer(older, newer)).toBe(false);
    // Equal timestamps are not newer — this is what makes applying the same
    // operation twice a no-op in Phase 5.
    expect(isNewer(older, older)).toBe(false);
  });
});

describe('createHlcClock()', () => {
  it('issues strictly increasing timestamps from a frozen clock', () => {
    const clock = createHlcClock({ nodeId: A, now: () => 1000 });
    const stamps = [clock.tick(), clock.tick(), clock.tick()];
    expect([...stamps].sort()).toEqual(stamps);
    expect(new Set(stamps).size).toBe(3);
  });

  it('advances when observing a remote timestamp', () => {
    const clock = createHlcClock({ nodeId: A, now: () => 1000 });
    clock.observe(encodeHlc(at(9000, 2, B)));
    expect(clock.state().millis).toBe(9000);
    expect(clock.tick() > encodeHlc(at(9000, 2, B))).toBe(true);
  });

  it('resumes from persisted state', () => {
    const clock = createHlcClock({ nodeId: A, initial: at(8000, 4, A), now: () => 1000 });
    expect(decodeHlc(clock.tick())).toEqual(at(8000, 5, A));
  });

  it('simulates two devices converging on one order', () => {
    let timeA = 1000;
    let timeB = 1200; // B's clock runs slightly ahead
    const deviceA = createHlcClock({ nodeId: A, now: () => timeA });
    const deviceB = createHlcClock({ nodeId: B, now: () => timeB });

    const a1 = deviceA.tick();
    const b1 = deviceB.tick();
    deviceA.observe(b1);
    timeA += 10;
    const a2 = deviceA.tick();
    deviceB.observe(a2);
    timeB += 10;
    const b2 = deviceB.tick();

    const ordered = [b2, a1, a2, b1].sort(compareHlcStrings);
    expect(ordered).toEqual([a1, b1, a2, b2]);
  });
});
