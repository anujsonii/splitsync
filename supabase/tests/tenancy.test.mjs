// What can one group reach of another?
//
// There is no server. The browser talks to Postgres directly with the anon
// key, so RLS is the entire authorisation layer. The interesting question is
// not "do the policies work" -- they are short enough to read -- but "what can
// a caller reach by sending a group_id and a row_id that do not belong
// together". A policy checks the group; nothing in one ties the row to it, and
// the client chooses both.
//
// Row ids are random uuids, so they cannot be guessed. But anyone who has left
// a group, or been removed from one, still remembers every id in it, and
// anyone holding an invite link knows a group id. Those are the cases below.
//
// Everything here runs as the `authenticated` role with a JWT, and pushes
// operations in one multi-row insert -- the way the browser does.

import { pathToFileURL } from 'node:url';

import { asUser, freshDatabase, hlc, pushBatch, reporter } from './harness.mjs';

const ALICE_AUTH = '00000000-0000-4000-8000-00000000a11c';
const ALICE = '11111111-1111-4111-8111-11111111a11c';
const MALLORY_AUTH = '00000000-0000-4000-8000-00000000ba11';
const MALLORY = '11111111-1111-4111-8111-11111111ba11';

const G_ALICE = '22222222-2222-4222-8222-2222222a11ce';
const G_MALLORY = '22222222-2222-4222-8222-22222222ba11';
const M_ALICE = '33333333-3333-4333-8333-3333333a11ce';
const M_MALLORY = '33333333-3333-4333-8333-33333333ba11';
const EXPENSE = '44444444-4444-4444-8444-444444444444';

const AT = '2026-12-13T09:00:00Z';

let counter = 0;
const nextOpId = () => {
  counter += 1;
  return `ffffffff-0000-4000-8000-${String(counter).padStart(12, '0')}`;
};

/** One push, as the signed-in user, in a single statement. */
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
        device_id: 'device-1',
        user_id: operation.user_id ?? userId,
        group_id: operation.group_id ?? null,
      })),
    ),
  );
}

export async function main() {
  const test = reporter('tenancy: what one group can reach of another');

  const db = await freshDatabase();
  await db.exec(`insert into auth.users (id, email) values
    ('${ALICE_AUTH}', 'alice@example.com'),
    ('${MALLORY_AUTH}', 'mallory@example.com');`);

  /** Expect a push to be refused, and for the stated reason. */
  async function refused(label, authUserId, userId, operations, because) {
    try {
      await push(db, authUserId, userId, operations);
      test.fail(label, 'the push was ACCEPTED');
    } catch (error) {
      const message = String(error.message);
      if (because !== undefined && !message.includes(because)) {
        test.fail(label, `refused, but for the wrong reason:\n${message}`);
      } else {
        test.pass(label, message.slice(0, 120));
      }
    }
  }

  // ---- the paths that have to work --------------------------------------

  // A device writes its profile row offline, before any account exists; the
  // sign-in operation claims it afterwards. Neither can wait for an app
  // identity, because this is the pair that establishes one.
  try {
    await push(db, ALICE_AUTH, ALICE, [
      {
        table: 'users',
        row: ALICE,
        fields: {
          name: 'Alice',
          email: null,
          upi_id: null,
          avatar_url: null,
          auth_user_id: null,
          updated_by: ALICE,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(1, 0, 'aaa'),
      },
      {
        table: 'users',
        row: ALICE,
        fields: { auth_user_id: ALICE_AUTH, email: 'alice@example.com' },
        hlc: hlc(2, 0, 'aaa'),
      },
    ]);
    test.pass('a new account creates its profile and then claims it');
  } catch (error) {
    test.fail('a new account creates its profile and then claims it', error.message);
  }

  // A whole group created offline, pushed in one statement. Every operation
  // after the first is authorised by membership that this same statement is
  // what creates -- the case a per-row policy check cannot admit.
  try {
    await push(db, ALICE_AUTH, ALICE, [
      {
        table: 'groups',
        row: G_ALICE,
        group_id: G_ALICE,
        fields: {
          name: 'Goa',
          emoji: '\u{1F3D6}',
          created_by: ALICE,
          created_at: AT,
          invite_code: 'alice-invite-code',
          updated_by: ALICE,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(10, 0, 'aaa'),
      },
      {
        table: 'group_members',
        row: M_ALICE,
        group_id: G_ALICE,
        fields: {
          group_id: G_ALICE,
          user_id: ALICE,
          guest_name: null,
          email: null,
          joined_at: AT,
          updated_by: ALICE,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(11, 0, 'aaa'),
      },
      {
        table: 'groups',
        row: G_ALICE,
        group_id: G_ALICE,
        fields: { name: 'Goa trip' },
        hlc: hlc(12, 0, 'aaa'),
      },
      {
        table: 'expenses',
        row: EXPENSE,
        group_id: G_ALICE,
        fields: {
          group_id: G_ALICE,
          description: 'Dinner',
          amount_paise: 120000,
          currency: 'INR',
          paid_by_member_id: M_ALICE,
          split_type: 'equal',
          date: '2026-12-13',
          category: 'food',
          receipt_image: null,
          created_by: ALICE,
          created_at: AT,
          updated_by: ALICE,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(13, 0, 'aaa'),
      },
    ]);
    const { rows } = await db.query('select name from public.groups where id = $1', [G_ALICE]);
    test.equal('a group created offline syncs in one batch', rows[0], { name: 'Goa trip' });
  } catch (error) {
    test.fail('a group created offline syncs in one batch', error.message);
  }

  // A day of offline use, synced only after signing in -- the path this app
  // exists for, and the one that is hardest to authorise.
  //
  // The device wrote its profile when it was first opened, and attributed
  // everything since to that local id. Signing in happened last, so the
  // operation that links the profile to the account is the LAST item in the
  // outbox -- behind every operation that needs the identity it establishes.
  {
    const DEV = '11111111-1111-4111-8111-11111111de01';
    const DEV_AUTH = '00000000-0000-4000-8000-00000000de01';
    const G = '22222222-2222-4222-8222-22222222de01';
    const M = '33333333-3333-4333-8333-33333333de01';
    await db.exec(`insert into auth.users (id, email) values ('${DEV_AUTH}', 'dev@example.com');`);
    try {
      await push(db, DEV_AUTH, DEV, [
        {
          table: 'users',
          row: DEV,
          fields: {
            name: 'Offline',
            email: null,
            upi_id: null,
            avatar_url: null,
            auth_user_id: null,
            updated_by: DEV,
            updated_at: AT,
            deleted: 0,
          },
          hlc: hlc(40, 0, 'ddd'),
        },
        {
          table: 'groups',
          row: G,
          group_id: G,
          fields: {
            name: 'Trip',
            emoji: '\u{1F9FE}',
            created_by: DEV,
            created_at: AT,
            invite_code: 'trip-code',
            updated_by: DEV,
            updated_at: AT,
            deleted: 0,
          },
          hlc: hlc(41, 0, 'ddd'),
        },
        {
          table: 'group_members',
          row: M,
          group_id: G,
          fields: {
            group_id: G,
            user_id: DEV,
            guest_name: null,
            email: null,
            joined_at: AT,
            updated_by: DEV,
            updated_at: AT,
            deleted: 0,
          },
          hlc: hlc(42, 0, 'ddd'),
        },
        // ... and only now does the person sign in.
        {
          table: 'users',
          row: DEV,
          fields: { auth_user_id: DEV_AUTH, email: 'dev@example.com' },
          hlc: hlc(99, 0, 'ddd'),
        },
      ]);
      const { rows } = await db.query('select name from public.groups where id = $1', [G]);
      test.equal('a day of offline use syncs when the sign-in is the last operation', rows[0], {
        name: 'Trip',
      });
    } catch (error) {
      test.fail('a day of offline use syncs when the sign-in is the last operation', error.message);
    }
  }

  // Mallory sets herself up the same way, legitimately.
  await push(db, MALLORY_AUTH, MALLORY, [
    {
      table: 'users',
      row: MALLORY,
      fields: {
        name: 'Mallory',
        email: null,
        upi_id: null,
        avatar_url: null,
        auth_user_id: MALLORY_AUTH,
        updated_by: MALLORY,
        updated_at: AT,
        deleted: 0,
      },
      hlc: hlc(20, 0, 'bbb'),
    },
  ]);
  await push(db, MALLORY_AUTH, MALLORY, [
    {
      table: 'groups',
      row: G_MALLORY,
      group_id: G_MALLORY,
      fields: {
        name: 'Mine',
        emoji: '\u{1F4B8}',
        created_by: MALLORY,
        created_at: AT,
        invite_code: 'mallory-invite-code',
        updated_by: MALLORY,
        updated_at: AT,
        deleted: 0,
      },
      hlc: hlc(21, 0, 'bbb'),
    },
    {
      table: 'group_members',
      row: M_MALLORY,
      group_id: G_MALLORY,
      fields: {
        group_id: G_MALLORY,
        user_id: MALLORY,
        guest_name: null,
        email: null,
        joined_at: AT,
        updated_by: MALLORY,
        updated_at: AT,
        deleted: 0,
      },
      hlc: hlc(22, 0, 'bbb'),
    },
  ]);

  // ---- and the paths that must not ---------------------------------------

  await refused(
    "filing another group's row under your own group",
    MALLORY_AUTH,
    MALLORY,
    [
      {
        table: 'expenses',
        row: EXPENSE,
        group_id: G_MALLORY,
        fields: { amount_paise: 1 },
        hlc: hlc(30, 0, 'bbb'),
      },
    ],
    'another group',
  );

  await refused(
    'reaching a row by leaving the group out altogether',
    MALLORY_AUTH,
    MALLORY,
    [{ table: 'expenses', row: EXPENSE, fields: { amount_paise: 1 }, hlc: hlc(31, 0, 'bbb') }],
    'belong to a group',
  );

  await refused(
    'writing into a group whose id you know but have not joined',
    MALLORY_AUTH,
    MALLORY,
    [
      {
        table: 'expenses',
        row: '44444444-4444-4444-8444-44444444dead',
        group_id: G_ALICE,
        fields: {
          group_id: G_ALICE,
          description: 'Injected',
          amount_paise: 1,
          currency: 'INR',
          paid_by_member_id: M_ALICE,
          split_type: 'equal',
          date: '2026-12-13',
          category: 'food',
          created_by: MALLORY,
          created_at: AT,
          updated_by: MALLORY,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(32, 0, 'bbb'),
      },
    ],
    'not a member',
  );

  await refused(
    'renaming a group you hold an invite to but have not joined',
    MALLORY_AUTH,
    MALLORY,
    [
      {
        table: 'groups',
        row: G_ALICE,
        group_id: G_ALICE,
        fields: { name: 'Owned', created_by: MALLORY },
        hlc: hlc(33, 0, 'bbb'),
      },
    ],
    'not a member',
  );

  await refused(
    "tombstoning someone else's group",
    MALLORY_AUTH,
    MALLORY,
    [
      {
        table: 'groups',
        row: G_ALICE,
        group_id: G_ALICE,
        fields: { deleted: 1, created_by: MALLORY },
        hlc: hlc(34, 0, 'bbb'),
      },
    ],
    'not a member',
  );

  // The one that a commit-time membership check alone would let through: take
  // over the membership row that grants the membership. apply_operation()
  // refuses it immediately, before the deferred check can be satisfied.
  await refused(
    "taking over another member's place in a group",
    MALLORY_AUTH,
    MALLORY,
    [
      {
        table: 'group_members',
        row: M_ALICE,
        group_id: G_ALICE,
        fields: { user_id: MALLORY },
        hlc: hlc(35, 0, 'bbb'),
      },
    ],
    'not a member',
  );

  await refused(
    "writing someone else's profile",
    MALLORY_AUTH,
    MALLORY,
    [{ table: 'users', row: ALICE, fields: { name: 'Not Alice' }, hlc: hlc(36, 0, 'bbb') }],
    'only by its owner',
  );

  // In her own group, so a false byline is the only thing left to refuse.
  await refused(
    'attributing an operation to another user',
    MALLORY_AUTH,
    MALLORY,
    [
      {
        table: 'expenses',
        row: '44444444-4444-4444-8444-4444444beef0',
        group_id: G_MALLORY,
        user_id: ALICE,
        fields: {
          group_id: G_MALLORY,
          description: 'Forged',
          amount_paise: 1,
          currency: 'INR',
          paid_by_member_id: M_MALLORY,
          split_type: 'equal',
          date: '2026-12-13',
          category: 'food',
          created_by: ALICE,
          created_at: AT,
          updated_by: ALICE,
          updated_at: AT,
          deleted: 0,
        },
        hlc: hlc(37, 0, 'bbb'),
      },
    ],
    'row-level security',
  );

  // Deferring identity must not mean skipping it: a signed-in caller who never
  // links a profile has no app identity at commit either, and that has to be a
  // refusal rather than a free pass.
  {
    const DRIFTER_AUTH = '00000000-0000-4000-8000-00000000d71f';
    const DRIFTER = '11111111-1111-4111-8111-11111111d71f';
    await db.exec(
      `insert into auth.users (id, email) values ('${DRIFTER_AUTH}', 'd@example.com');`,
    );
    await refused(
      'a caller who never links a profile is still refused',
      DRIFTER_AUTH,
      DRIFTER,
      [
        {
          table: 'groups',
          row: '22222222-2222-4222-8222-22222222d71f',
          group_id: '22222222-2222-4222-8222-22222222d71f',
          fields: {
            name: 'Ghost',
            emoji: '\u{1F47B}',
            created_by: DRIFTER,
            created_at: AT,
            invite_code: 'ghost-code',
            updated_by: DRIFTER,
            updated_at: AT,
            deleted: 0,
          },
          hlc: hlc(50, 0, 'ggg'),
        },
      ],
      'no profile on the server yet',
    );
  }

  // Signed in by magic link once, by Google later: two auth accounts, and the
  // outbox holds a link operation for each. Last writer wins settles it, but
  // only if nothing judges the moment in between.
  {
    const OLD_AUTH = '00000000-0000-4000-8000-0000000001d0';
    const NEW_AUTH = '00000000-0000-4000-8000-000000000205';
    const TWICE = '11111111-1111-4111-8111-11111111aaaa';
    await db.exec(`insert into auth.users (id, email) values
      ('${OLD_AUTH}', 'twice@example.com'), ('${NEW_AUTH}', 'twice@example.com');`);
    try {
      await push(db, NEW_AUTH, TWICE, [
        {
          table: 'users',
          row: TWICE,
          fields: {
            name: 'Twice',
            email: null,
            upi_id: null,
            avatar_url: null,
            auth_user_id: null,
            updated_by: TWICE,
            updated_at: AT,
            deleted: 0,
          },
          hlc: hlc(60, 0, 'ttt'),
        },
        { table: 'users', row: TWICE, fields: { auth_user_id: OLD_AUTH }, hlc: hlc(61, 0, 'ttt') },
        { table: 'users', row: TWICE, fields: { auth_user_id: NEW_AUTH }, hlc: hlc(62, 0, 'ttt') },
      ]);
      const { rows } = await db.query('select auth_user_id from public.users where id = $1', [
        TWICE,
      ]);
      test.equal('two sign-ins in one push leave the profile with the newer account', rows[0], {
        auth_user_id: NEW_AUTH,
      });
    } catch (error) {
      test.fail('two sign-ins in one push leave the profile with the newer account', error.message);
    }
  }

  // And deferring that check must not make a claimed profile takeable.
  await refused(
    'a profile already claimed by another account cannot be taken over',
    MALLORY_AUTH,
    ALICE,
    [
      {
        table: 'users',
        row: ALICE,
        fields: { auth_user_id: MALLORY_AUTH },
        hlc: hlc(63, 0, 'bbb'),
      },
    ],
  );

  // ---- reading ------------------------------------------------------------

  const expenses = await asUser(db, MALLORY_AUTH, () =>
    db.query('select count(*)::int as n from public.expenses'),
  );
  test.equal("another group's expenses are not readable", expenses.rows[0], { n: 0 });

  const log = await asUser(db, MALLORY_AUTH, () =>
    db.query('select count(*)::int as n from public.operations where group_id = $1', [G_ALICE]),
  );
  test.equal("another group's operation log is not readable", log.rows[0], { n: 0 });

  const own = await asUser(db, ALICE_AUTH, () =>
    db.query('select description, amount_paise from public.expenses'),
  );
  test.equal('and your own group still reads normally', own.rows, [
    { description: 'Dinner', amount_paise: 120000n },
  ]);

  await db.close();
  return test.done();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit((await main()) === 0 ? 0 : 1);
}
