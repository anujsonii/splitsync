import 'fake-indexeddb/auto';
import { SplitSyncDatabase } from '@/db/db';
import { newId } from '@/lib/ids';
import { createHlcClock } from '@/sync/hlc';
import type { WriteContext } from '@/db/write';

/**
 * Test harness for the database layer.
 *
 * Each test gets its own uniquely-named IndexedDB and its own clock, so tests
 * share no state and can run in parallel. Time is injected and frozen by
 * default: a test that needs two writes to differ in time advances it
 * explicitly, which makes ordering assertions deterministic rather than
 * dependent on how fast the machine is.
 */
export interface TestHarness {
  readonly db: SplitSyncDatabase;
  readonly ctx: WriteContext;
  /** Move the simulated clock forward. */
  readonly advance: (millis: number) => void;
  readonly close: () => Promise<void>;
}

export interface HarnessOptions {
  readonly userId?: string;
  readonly deviceId?: string;
  readonly startTime?: number;
}

export async function createTestHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const {
    userId = 'user-1',
    deviceId = 'device-1',
    startTime = Date.parse('2026-12-13T09:00:00.000Z'),
  } = options;

  let current = startTime;
  const now = () => new Date(current);

  const db = new SplitSyncDatabase(`splitsync-test-${newId()}`);
  await db.open();

  const ctx: WriteContext = {
    db,
    userId,
    deviceId,
    clock: createHlcClock({ nodeId: deviceId, now: () => current }),
    now,
  };

  return {
    db,
    ctx,
    advance: (millis: number) => {
      current += millis;
    },
    close: async () => {
      db.close();
      await Promise.resolve();
    },
  };
}
