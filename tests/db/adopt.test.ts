import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from '../helpers/database';
import { adoptProfile, reconcileIdentity } from '@/db/repositories/adopt';
import { createGroup } from '@/db/repositories/groups';
import { addMember } from '@/db/repositories/members';
import { createExpense } from '@/db/repositories/expenses';
import { computeSplits } from '@/features/expenses/splits';
import { META_KEYS, type UserRow } from '@/db/types';
import { signedPaise, type Paise } from '@/lib/money';

/**
 * Signing in on a second device.
 *
 * The device has already been used offline: it has its own profile, a group,
 * a member row for itself, an expense, and a queue of operations that have
 * never been pushed. Signing in reveals that the account already owns a
 * different profile, created on the first device. The local one has to give
 * way, and everything pointing at it has to follow.
 */

const p = (value: number): Paise => signedPaise(value);

const LOCAL = 'user-1';
const SERVER = 'profile-from-device-a';
const ACCOUNT = 'auth-account-1';

let harness: TestHarness;

beforeEach(async () => {
  harness = await createTestHarness({ userId: LOCAL });
  const { db, ctx } = harness;
  await db.users.add({
    id: LOCAL,
    auth_user_id: null,
    name: 'Asha',
    email: null,
    upi_id: 'asha@okaxis',
    avatar_url: null,
    hlc: `000000000000000:00000:${ctx.deviceId}`,
    field_hlc: {},
    updated_by: '',
    updated_at: '2026-12-13T09:00:00.000Z',
    deleted: 0,
  } satisfies UserRow);
  await db.meta.put({ key: META_KEYS.currentUserId, value: LOCAL });
});

afterEach(async () => {
  await harness.close();
});

async function seedOfflineWork() {
  const { ctx } = harness;
  const { group, creatorMember } = await createGroup(ctx, { name: 'Goa trip', emoji: '🏖️' });
  harness.advance(1000);
  const guest = await addMember(ctx, group.id, { kind: 'guest', name: 'Ravi' });
  harness.advance(1000);
  await createExpense(ctx, group.id, {
    form: {
      description: 'Taxi',
      amount: '400',
      paid_by_member_id: creatorMember.id,
      split_type: 'equal',
      category: 'travel',
      date: '2026-12-13',
    },
    splits: computeSplits({
      total: p(40_000),
      splitType: 'equal',
      participants: [creatorMember.id, guest.id].map((memberId) => ({
        memberId,
        included: true,
        value: '',
      })),
    }).splits,
  });
  return { group, creatorMember };
}

describe('adoptProfile', () => {
  it('moves the local identity onto the profile the account already owns', async () => {
    const { db } = harness;
    const { group } = await seedOfflineWork();
    const queuedBefore = await db.outbox.count();
    expect(queuedBefore).toBeGreaterThan(0);

    const result = await adoptProfile(db, LOCAL, SERVER);

    expect(result).toEqual({ adopted: true, from: LOCAL, to: SERVER });

    // The retired profile is gone and the adopted one carries the local name
    // forward, at the zero version so the server's copy wins on the next pull.
    expect(await db.users.get(LOCAL)).toBeUndefined();
    const adopted = await db.users.get(SERVER);
    expect(adopted?.name).toBe('Asha');
    expect(adopted?.upi_id).toBe('asha@okaxis');
    expect(adopted?.field_hlc).toEqual({});
    expect(adopted?.hlc.startsWith('000000000000000:00000:')).toBe(true);

    // Which member of the group is "me".
    const members = await db.group_members.where('group_id').equals(group.id).toArray();
    expect(members.filter((m) => m.user_id === SERVER)).toHaveLength(1);
    expect(members.filter((m) => m.user_id === LOCAL)).toHaveLength(0);

    // Authorship, which the activity feed resolves to a name.
    expect((await db.groups.get(group.id))?.created_by).toBe(SERVER);
    const expenses = await db.expenses.toArray();
    expect(expenses.map((e) => e.created_by)).toEqual([SERVER]);

    // And the current user, so the next start-up resumes as the new identity.
    expect((await db.meta.get(META_KEYS.currentUserId))?.value).toBe(SERVER);
  });

  it('rewrites the queued operations rather than dropping them', async () => {
    const { db } = harness;
    await seedOfflineWork();
    const before = await db.outbox.count();

    await adoptProfile(db, LOCAL, SERVER);

    const after = await db.outbox.orderBy('seq').toArray();
    expect(after).toHaveLength(before);
    // Every operation is now authored by the adopted profile...
    expect(after.every((entry) => entry.user_id === SERVER)).toBe(true);
    // ...and none of them still mentions the retired one anywhere.
    expect(JSON.stringify(after).includes(LOCAL)).toBe(false);

    // Specifically: the membership operation's payload names the new profile.
    const membership = after.filter((entry) => entry.table === 'group_members');
    const mine = membership.filter((entry) => entry.changed_fields['user_id'] === SERVER);
    expect(mine).toHaveLength(1);
  });

  it('leaves a profile that belongs to another account alone', async () => {
    const { db } = harness;
    await db.users.update(LOCAL, { auth_user_id: 'some-other-account' });

    const result = await adoptProfile(db, LOCAL, SERVER, ACCOUNT);

    expect(result.adopted).toBe(false);
    expect(await db.users.get(LOCAL)).toBeDefined();
    expect(await db.users.get(SERVER)).toBeUndefined();
  });

  it('still adopts when this device already claimed the account locally', async () => {
    // The state every device that signed in before this existed is in: it
    // wrote `auth_user_id` to its own row optimistically, and the server has
    // refused every push since. Refusing to adopt here would leave exactly
    // the devices this is for permanently stuck.
    const { db } = harness;
    await db.users.update(LOCAL, { auth_user_id: ACCOUNT });

    const result = await adoptProfile(db, LOCAL, SERVER, ACCOUNT);

    expect(result.adopted).toBe(true);
    expect(await db.users.get(LOCAL)).toBeUndefined();
    expect((await db.meta.get(META_KEYS.currentUserId))?.value).toBe(SERVER);
  });

  it('does nothing when the ids already match', async () => {
    const result = await adoptProfile(harness.db, LOCAL, LOCAL);
    expect(result.adopted).toBe(false);
  });

  it('keeps a profile row that has already been pulled from the server', async () => {
    const { db } = harness;
    await db.users.add({
      id: SERVER,
      auth_user_id: 'account-1',
      name: 'Asha Patel',
      email: 'asha@example.com',
      upi_id: null,
      avatar_url: null,
      hlc: '001800000000000:00001:device-a',
      field_hlc: { name: '001800000000000:00001:device-a' },
      updated_by: SERVER,
      updated_at: '2026-12-13T10:00:00.000Z',
      deleted: 0,
    } satisfies UserRow);

    await adoptProfile(db, LOCAL, SERVER);

    // The server's copy is the real one; the placeholder must not clobber it.
    const adopted = await db.users.get(SERVER);
    expect(adopted?.name).toBe('Asha Patel');
    expect(adopted?.auth_user_id).toBe('account-1');
  });
});

describe('reconcileIdentity', () => {
  it('adopts when the server reports a different profile', async () => {
    const result = await reconcileIdentity(harness.db, LOCAL, ACCOUNT, () =>
      Promise.resolve(SERVER),
    );
    expect(result.adopted).toBe(true);
  });

  it('does not adopt when the account owns no profile yet', async () => {
    const result = await reconcileIdentity(harness.db, LOCAL, ACCOUNT, () => Promise.resolve(null));
    expect(result.adopted).toBe(false);
    expect(await harness.db.users.get(LOCAL)).toBeDefined();
  });

  it('treats a failed lookup as unknown, never as "no profile"', async () => {
    const result = await reconcileIdentity(harness.db, LOCAL, ACCOUNT, () =>
      Promise.reject(new Error('offline')),
    );
    expect(result.adopted).toBe(false);
    expect((await harness.db.meta.get(META_KEYS.currentUserId))?.value).toBe(LOCAL);
  });
});
