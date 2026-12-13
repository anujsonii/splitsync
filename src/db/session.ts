import { db, type SplitSyncDatabase } from '@/db/db';
import { META_KEYS, type UserRow } from '@/db/types';
import { newId } from '@/lib/ids';
import { createHlcClock, initialHlc, type HlcState } from '@/sync/hlc';
import { getDeviceId } from '@/sync/device';
import type { WriteContext } from '@/db/write';

/**
 * Who is writing, and with which clock.
 *
 * The app is usable before anyone signs in: opening it for the first time
 * creates a *local* user row so that expenses have an author and the HLC has a
 * node. Phase 4 links that local user to a Supabase account rather than
 * replacing it, so nothing created offline is orphaned by signing in later.
 */

const DEFAULT_USER_NAME = 'You';

function isHlcState(value: unknown): value is HlcState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<HlcState>;
  return (
    typeof candidate.millis === 'number' &&
    typeof candidate.counter === 'number' &&
    typeof candidate.nodeId === 'string'
  );
}

/** Read the local user, creating one on first run. */
export async function ensureLocalUser(database: SplitSyncDatabase): Promise<UserRow> {
  const stored = await database.meta.get(META_KEYS.currentUserId);
  const existingId = typeof stored?.value === 'string' ? stored.value : null;

  if (existingId !== null) {
    const user = await database.users.get(existingId);
    if (user !== undefined) {
      return user;
    }
  }

  const deviceId = getDeviceId();
  const now = new Date().toISOString();
  const user: UserRow = {
    id: newId(),
    auth_user_id: null,
    name: DEFAULT_USER_NAME,
    email: null,
    upi_id: null,
    avatar_url: null,
    // The bootstrap row is written directly rather than through `applyWrites`:
    // there is no user to attribute it to yet, and it must not be pushed —
    // Phase 4 reconciles it with the real account.
    hlc: `000000000000000:00000:${deviceId}`,
    // No field clocks: every field is at the zero version, so the first real
    // write to any of them wins, and so does any incoming operation.
    field_hlc: {},

    updated_by: '',
    updated_at: now,
    deleted: 0,
  };

  await database.transaction('rw', [database.users, database.meta], async () => {
    await database.users.add(user);
    await database.meta.put({ key: META_KEYS.currentUserId, value: user.id });
  });

  return user;
}

/**
 * Build the write context: current user, device, and a clock resumed from
 * whatever was persisted.
 */
export async function createWriteContext(
  database: SplitSyncDatabase = db,
  now: () => Date = () => new Date(),
): Promise<WriteContext> {
  const user = await ensureLocalUser(database);
  const deviceId = getDeviceId();

  const storedClock = await database.meta.get(META_KEYS.hlcState);
  const initial =
    isHlcState(storedClock?.value) && storedClock.value.nodeId === deviceId
      ? storedClock.value
      : initialHlc(deviceId);

  return {
    db: database,
    userId: user.id,
    deviceId,
    clock: createHlcClock({ nodeId: deviceId, initial, now: () => now().getTime() }),
    now,
  };
}

/**
 * The app's shared context, created once.
 *
 * Memoised as a promise so concurrent callers during startup cannot each
 * bootstrap a different local user.
 */
let contextPromise: Promise<WriteContext> | null = null;

export function getWriteContext(): Promise<WriteContext> {
  contextPromise ??= createWriteContext();
  return contextPromise;
}

/** Test seam. */
export function resetWriteContext(): void {
  contextPromise = null;
}
