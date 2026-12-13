import type { EntityTable } from 'dexie';

import type { SplitSyncDatabase } from '@/db/db';
import { META_KEYS, type OutboxEntry, type UserRow } from '@/db/types';
import { getDeviceId } from '@/sync/device';

/**
 * Taking over the profile an account already owns.
 *
 * The app gives every device a local profile the moment it is opened, long
 * before anyone signs in — that is what makes it usable offline. Sign in on a
 * *second* device and there are now two local profiles for one person, and
 * `users.auth_user_id` is unique, so the second one cannot claim the account.
 * Left alone, the second device's sync fails on its first push and never
 * recovers: the device that most needs syncing is the one that cannot.
 *
 * Keeping both profiles is not an alternative. They would be two members of
 * every shared group, splitting one person's balance between two identities.
 *
 * So the second device gives up its own profile id and adopts the one the
 * account already has. Everything local that referred to the old id is
 * rewritten to the new one, the outbox included — nothing has been pushed
 * from here yet, because pushing needs a session and this is the first one,
 * so no history anywhere disagrees with the rewrite.
 *
 * Only ever done for a profile that belongs to nobody, or to the account
 * signing in. A device whose profile belongs to a *different* account has
 * synced under that identity, and rewriting its history would be a different
 * and much less safe thing.
 *
 * Note "or to the account signing in": a device that signed in before this
 * existed has already written `auth_user_id` to its own local row, optimis-
 * tically, and had every push since refused. That is precisely the device
 * this is for, so a locally-claimed profile is not a reason to refuse.
 */

export interface AdoptionResult {
  readonly adopted: boolean;
  readonly from: string;
  readonly to: string;
}

/**
 * Every column that holds a profile id.
 *
 * `expenses.paid_by_member_id` and the settlement endpoints are deliberately
 * absent: they point at a *member* row, not at a profile, precisely so that a
 * group can contain people who have no account at all.
 */
const PROFILE_FIELDS = ['user_id', 'created_by', 'updated_by'] as const;

/** Return `row` with every profile field equal to `from` set to `to`. */
function remapFields<T extends object>(row: T, from: string, to: string): T {
  let next = row;
  for (const field of PROFILE_FIELDS) {
    if ((next as Record<string, unknown>)[field] === from) {
      next = { ...next, [field]: to };
    }
  }
  return next;
}

/** Rewrite every row of one table in place. Returns nothing: it either works
 *  or the surrounding transaction aborts and the adoption never happened. */
async function remapTable<T extends { readonly id: string }>(
  table: EntityTable<T, 'id'>,
  from: string,
  to: string,
): Promise<void> {
  const rows = await table.toArray();
  for (const row of rows) {
    const next = remapFields(row, from, to);
    if (next !== row) {
      await table.put(next);
    }
  }
}

/** Rewrite one queued operation to come from the adopted profile. */
export function reattribute(entry: OutboxEntry, from: string, to: string): OutboxEntry {
  const changed: Record<string, unknown> = { ...entry.changed_fields };

  // A group_members operation names the profile in its payload too: `user_id`
  // there is the field that says *which member* this row is. `created_by`
  // records authorship on groups, expenses and settlements.
  for (const field of PROFILE_FIELDS) {
    if (changed[field] === from) {
      changed[field] = to;
    }
  }

  return {
    ...entry,
    changed_fields: changed,
    user_id: entry.user_id === from ? to : entry.user_id,
    // A users operation is *about* the profile row, so its subject moves too.
    row_id: entry.table === 'users' && entry.row_id === from ? to : entry.row_id,
  };
}

/**
 * Adopt `serverProfileId` in place of this device's local profile.
 *
 * Returns `adopted: false` when there is nothing to do — the ids already
 * match, or the local profile belongs to an account of its own.
 */
export async function adoptProfile(
  database: SplitSyncDatabase,
  localProfileId: string,
  serverProfileId: string,
  authUserId: string | null = null,
): Promise<AdoptionResult> {
  const unchanged: AdoptionResult = {
    adopted: false,
    from: localProfileId,
    to: serverProfileId,
  };

  if (localProfileId === serverProfileId) {
    return unchanged;
  }

  const local = await database.users.get(localProfileId);
  if (local !== undefined && local.auth_user_id !== null && local.auth_user_id !== authUserId) {
    // Linked to someone else's account. Not ours to rewrite.
    return unchanged;
  }

  const deviceId = getDeviceId();

  await database.transaction(
    'rw',
    [
      database.users,
      database.groups,
      database.group_members,
      database.expenses,
      database.expense_splits,
      database.settlements,
      database.outbox,
      database.meta,
    ],
    async () => {
      // The adopted row is a placeholder at the zero version, exactly like the
      // bootstrap row: the account's real profile lives on the server and
      // arrives on the next pull, and every field of it must win over this.
      // The local display values are carried over so the UI is not blank in
      // the meantime.
      const adopted: UserRow = {
        id: serverProfileId,
        auth_user_id: null,
        name: local?.name ?? 'You',
        email: local?.email ?? null,
        upi_id: local?.upi_id ?? null,
        avatar_url: local?.avatar_url ?? null,
        hlc: `000000000000000:00000:${deviceId}`,
        field_hlc: {},
        updated_by: '',
        updated_at: new Date().toISOString(),
        deleted: 0,
      };

      const alreadyPulled = await database.users.get(serverProfileId);
      if (alreadyPulled === undefined) {
        await database.users.put(adopted);
      }
      if (local !== undefined) {
        await database.users.delete(localProfileId);
      }

      // Rows this device materialised before signing in still name the old
      // profile as their member, author or last editor. The activity feed
      // resolves those ids to names, so leaving them behind would show this
      // person's own actions as someone unknown.
      await remapTable(database.groups, localProfileId, serverProfileId);
      await remapTable(database.group_members, localProfileId, serverProfileId);
      await remapTable(database.expenses, localProfileId, serverProfileId);
      await remapTable(database.expense_splits, localProfileId, serverProfileId);
      await remapTable(database.settlements, localProfileId, serverProfileId);

      // Queued operations, which have never left this device.
      const queued = await database.outbox.toArray();
      for (const entry of queued) {
        await database.outbox.put(reattribute(entry, localProfileId, serverProfileId));
      }

      await database.meta.put({ key: META_KEYS.currentUserId, value: serverProfileId });
    },
  );

  return { adopted: true, from: localProfileId, to: serverProfileId };
}

/**
 * Ask the server which profile this account owns, and adopt it if it is not
 * the one this device has been using.
 *
 * `lookup` is injected rather than imported so this stays testable without a
 * network, and so `adopt.ts` does not pull Supabase into the bundle.
 *
 * A failed lookup is treated as "don't know", not as "no profile": the device
 * may simply be offline, and guessing wrong in that direction would fork the
 * person's identity. Signing in offline therefore links optimistically, as
 * before; if that turns out to have been a second device, the push is refused
 * and the next online start-up — which calls this again — adopts and rewrites
 * the queued operations, including the refused link itself.
 */
export async function reconcileIdentity(
  database: SplitSyncDatabase,
  localProfileId: string,
  authUserId: string | null,
  lookup: () => Promise<string | null>,
): Promise<AdoptionResult> {
  let owned: string | null;
  try {
    owned = await lookup();
  } catch {
    return { adopted: false, from: localProfileId, to: localProfileId };
  }

  if (owned === null || owned === localProfileId) {
    return { adopted: false, from: localProfileId, to: localProfileId };
  }

  return adoptProfile(database, localProfileId, owned, authUserId);
}
