// One person, two devices.
//
// Every device creates a local profile the moment the app is opened, because
// the app works before anyone signs in. Sign in on a second device and that
// account now has two profiles -- and `users.auth_user_id` is unique, so the
// second one cannot be linked. This suite pins down both halves of that:
// the server must refuse the naive push (otherwise the uniqueness is a lie),
// and must accept the push the client sends after adopting the profile the
// account already owns (otherwise the fix does not work).
//
// The adoption itself happens in the browser, in `src/db/repositories/adopt.ts`
// -- there is nothing to do on the server. What is tested here is that the
// shape of what the client sends afterwards is one the policies admit.

import { pathToFileURL } from 'node:url';

import { asUser, freshDatabase, hlc, pushBatch, reporter } from './harness.mjs';

const AUTH = '00000000-0000-4000-8000-0000000a5aa0';
const DEVICE_A = '11111111-1111-4111-8111-1111111a5aa0';
// The profile device B invented for itself while offline, before signing in.
const DEVICE_B = '11111111-1111-4111-8111-11111111b0b0';

const GROUP_A = '22222222-2222-4222-8222-222222222aaa';
const GROUP_B = '22222222-2222-4222-8222-222222222bbb';
const MEMBER_A = '33333333-3333-4333-8333-333333333aaa';
const MEMBER_B = '33333333-3333-4333-8333-333333333bbb';

const AT = '2026-12-13T09:00:00Z';

let counter = 0;
const nextOpId = () => {
  counter += 1;
  return `eeeeeeee-0000-4000-8000-${String(counter).padStart(12, '0')}`;
};

async function push(db, authUserId, userId, operations) {
  return asUser(db, authUserId, () =>
    pushBatch(
      db,
      operations.map((operation) => ({
        op_id: nextOpId(),
        table_name: operation.table,
        row_id: operation.row,
        changed_fields: operation.fields,
        hlc: operation.hlc,
        device_id: operation.device ?? 'device-a',
        user_id: operation.user_id ?? userId,
        group_id: operation.group_id ?? null,
      })),
    ),
  );
}

/** The operations a device queues while creating a group offline. */
function groupCreatedOffline({ profile, group, member, name, invite, device, at }) {
  return [
    {
      table: 'groups',
      row: group,
      group_id: group,
      device,
      fields: {
        name,
        emoji: '\u{1F3D6}',
        created_by: profile,
        created_at: AT,
        invite_code: invite,
        currency: 'INR',
        updated_by: profile,
        updated_at: AT,
        deleted: 0,
      },
      hlc: hlc(at, 0, device),
    },
    {
      table: 'group_members',
      row: member,
      group_id: group,
      device,
      fields: {
        group_id: group,
        user_id: profile,
        guest_name: null,
        email: null,
        joined_at: AT,
        updated_by: profile,
        updated_at: AT,
        deleted: 0,
      },
      hlc: hlc(at + 1, 0, device),
    },
  ];
}

export async function main() {
  const test = reporter('identity: one person, two devices');

  const db = await freshDatabase();
  await db.exec(`insert into auth.users (id, email) values ('${AUTH}', 'asha@example.com');`);

  // ---- device A: the first sign-in, which is the easy case ---------------

  try {
    await push(db, AUTH, DEVICE_A, [
      {
        table: 'users',
        row: DEVICE_A,
        fields: {
          name: 'Asha',
          email: null,
          upi_id: null,
          avatar_url: null,
          auth_user_id: null,
          updated_by: DEVICE_A,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(1, 0, 'aaa'),
      },
      {
        table: 'users',
        row: DEVICE_A,
        fields: { auth_user_id: AUTH, email: 'asha@example.com' },
        hlc: hlc(2, 0, 'aaa'),
      },
      ...groupCreatedOffline({
        profile: DEVICE_A,
        group: GROUP_A,
        member: MEMBER_A,
        name: 'Goa',
        invite: 'device-a-invite',
        device: 'aaa',
        at: 3,
      }),
    ]);
    test.pass('device A signs in and syncs the group it made offline');
  } catch (error) {
    test.fail('device A signs in and syncs the group it made offline', error.message);
  }

  // What the client asks on the next sign-in, anywhere: which profile does
  // this account already hold? This is the whole server side of the fix.
  const owned = await asUser(db, AUTH, () => db.query('select public.current_app_user_id() as id'));
  test.equal('the account can be asked which profile it owns', owned.rows[0], { id: DEVICE_A });

  // ---- device B, before adoption: must be refused ------------------------

  // This is the bug as a user met it: sixteen operations queued, every push
  // refused, forever. If this check ever starts passing the push, the
  // uniqueness of `auth_user_id` has been lost and one person can hold two
  // profiles -- two members in every shared group, with their balance split
  // between them.
  try {
    await push(db, AUTH, DEVICE_B, [
      {
        table: 'users',
        row: DEVICE_B,
        fields: {
          name: 'Asha',
          email: null,
          upi_id: null,
          avatar_url: null,
          auth_user_id: null,
          updated_by: DEVICE_B,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(10, 0, 'bbb'),
        device: 'bbb',
      },
      {
        table: 'users',
        row: DEVICE_B,
        fields: { auth_user_id: AUTH },
        hlc: hlc(11, 0, 'bbb'),
        device: 'bbb',
      },
    ]);
    test.fail('a second device cannot claim the account under its own profile', 'ACCEPTED');
  } catch (error) {
    const message = String(error.message);
    const expected =
      message.includes('users_auth_user_id_key') || message.includes('another account');
    if (expected) {
      test.pass(
        'a second device cannot claim the account under its own profile',
        message.slice(0, 120),
      );
    } else {
      test.fail(
        'a second device cannot claim the account under its own profile',
        `refused, but for the wrong reason:\n${message}`,
      );
    }
  }

  // ---- device B, after adoption: must be accepted ------------------------

  // The client has rewritten its queue: the profile operations are gone (the
  // account's profile already exists and device B has nothing to say about
  // it), and everything else now comes from DEVICE_A. The group it made
  // offline is pushed under the adopted identity.
  try {
    await push(
      db,
      AUTH,
      DEVICE_A,
      groupCreatedOffline({
        profile: DEVICE_A,
        group: GROUP_B,
        member: MEMBER_B,
        name: 'Manali',
        invite: 'device-b-invite',
        device: 'bbb',
        at: 20,
      }),
    );
    test.pass('after adopting, device B syncs its offline group under the one identity');
  } catch (error) {
    test.fail(
      'after adopting, device B syncs its offline group under the one identity',
      error.message,
    );
  }

  // One person, one profile, two groups, one member row in each.
  const state = await asUser(db, AUTH, () =>
    db.query(
      `select
        (select count(*)::int from public.users where auth_user_id = $1) as profiles,
        (select count(*)::int from public.groups where deleted = 0)      as groups,
        (select count(*)::int from public.group_members
          where user_id = $2 and deleted = 0)                            as memberships`,
      [AUTH, DEVICE_A],
    ),
  );
  test.equal('both devices end up as the same single member', state.rows[0], {
    profiles: 1,
    groups: 2,
    memberships: 2,
  });

  // And the profile device B invented never reached the server at all.
  const stray = await asUser(db, AUTH, () =>
    db.query('select count(*)::int as n from public.users where id = $1', [DEVICE_B]),
  );
  test.equal("the second device's throwaway profile was never created", stray.rows[0], { n: 0 });

  await db.close();
  return test.done();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit((await main()) === 0 ? 0 : 1);
}
