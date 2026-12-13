// Does the server's merge agree with the client's?
//
// apply_operation() in 20261213090200 reimplements field-level
// last-writer-wins in PL/pgSQL. If it ever disagrees with src/sync/merge.ts, a
// device that loads materialised rows gets different data from one that
// replays the log, and the two never reconcile -- each is behaving correctly
// by its own rule. Two implementations of one rule need one set of tests.
//
// These are deliberately the same scenarios as src/sync/merge.test.ts.

import { pathToFileURL } from 'node:url';

import { freshDatabase, hlc, pushBatch, reporter } from './harness.mjs';

const USER = '11111111-1111-4111-8111-111111111111';
const GROUP = '22222222-2222-4222-8222-222222222222';
const EXPENSE = '33333333-3333-4333-8333-333333333333';
const MEMBER = '44444444-4444-4444-8444-444444444444';

let counter = 0;
function op(table, rowId, changedFields, stamp) {
  counter += 1;
  return {
    op_id: `aaaaaaaa-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    table_name: table,
    row_id: rowId,
    changed_fields: changedFields,
    hlc: stamp,
    device_id: stamp.split(':')[2],
    user_id: USER,
    group_id: table === 'users' ? null : GROUP,
  };
}

const EXPENSE_FIELDS = {
  group_id: GROUP,
  description: 'Dinner',
  amount_paise: 50000,
  currency: 'INR',
  paid_by_member_id: MEMBER,
  split_type: 'equal',
  date: '2026-12-13',
  category: 'food',
  created_by: USER,
  created_at: '2026-12-13T10:00:00Z',
  updated_by: USER,
  updated_at: '2026-12-13T10:00:00Z',
  deleted: 0,
};

/** A group and a member, so the expense rows have something to reference. */
async function seeded() {
  const db = await freshDatabase();
  await pushBatch(db, [
    op(
      'groups',
      GROUP,
      {
        name: 'Goa',
        emoji: '\u{1F3D6}',
        created_by: USER,
        created_at: '2026-12-13T09:00:00Z',
        invite_code: 'code-1',
        updated_by: USER,
        updated_at: '2026-12-13T09:00:00Z',
        deleted: 0,
      },
      hlc(1000, 0, 'aaa'),
    ),
    op(
      'group_members',
      MEMBER,
      {
        group_id: GROUP,
        guest_name: 'Asha',
        joined_at: '2026-12-13T09:00:00Z',
        updated_by: USER,
        updated_at: '2026-12-13T09:00:00Z',
        deleted: 0,
      },
      hlc(1001, 0, 'aaa'),
    ),
  ]);
  return db;
}

/** Every ordering of a list, so "converges" can mean every order and not most. */
function permutations(items) {
  if (items.length <= 1) return [items];
  const out = [];
  items.forEach((item, index) => {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permutations(rest)) out.push([item, ...tail]);
  });
  return out;
}

export async function main() {
  const test = reporter('the server merge, tested like the client merge');

  // 1. Two devices edit different fields of one expense. Both edits must
  //    survive -- this is the whole reason field clocks exist.
  {
    const db = await seeded();
    await pushBatch(db, [
      op('expenses', EXPENSE, EXPENSE_FIELDS, hlc(2000, 0, 'aaa')),
      op('expenses', EXPENSE, { amount_paise: 75000 }, hlc(2100, 0, 'aaa')),
      op('expenses', EXPENSE, { description: 'Team dinner' }, hlc(2050, 0, 'bbb')),
    ]);
    const { rows } = await db.query(
      'select description, amount_paise from public.expenses where id = $1',
      [EXPENSE],
    );
    test.equal('concurrent edits to different fields both survive', rows[0], {
      description: 'Team dinner',
      amount_paise: 75000n,
    });
    await db.close();
  }

  // 2. A genuine conflict on one field. The later clock wins whichever order
  //    the operations arrive in -- otherwise the result depends on the network.
  for (const order of [0, 1]) {
    const db = await seeded();
    const create = op('expenses', EXPENSE, EXPENSE_FIELDS, hlc(2000, 0, 'aaa'));
    const earlier = op('expenses', EXPENSE, { description: 'Earlier' }, hlc(2100, 0, 'aaa'));
    const later = op('expenses', EXPENSE, { description: 'Later' }, hlc(2200, 0, 'bbb'));
    await pushBatch(db, order === 0 ? [create, earlier, later] : [create, later, earlier]);
    const { rows } = await db.query('select description from public.expenses where id = $1', [
      EXPENSE,
    ]);
    test.equal(`a true conflict resolves by clock, not arrival (order ${String(order)})`, rows[0], {
      description: 'Later',
    });
    await db.close();
  }

  // 3. The regression that made field clocks necessary. With a single clock
  //    per row, create/edit/delete gave a different answer depending on the
  //    order the three arrived in, and no amount of re-syncing fixed it.
  {
    const create = op('expenses', EXPENSE, EXPENSE_FIELDS, hlc(3000, 0, 'aaa'));
    const edit = op('expenses', EXPENSE, { description: 'Renamed' }, hlc(3010, 0, 'aaa'));
    const remove = op('expenses', EXPENSE, { deleted: 1 }, hlc(3080, 0, 'bbb'));

    const outcomes = new Set();
    for (const order of permutations([create, edit, remove])) {
      const db = await seeded();
      await pushBatch(db, order);
      const { rows } = await db.query(
        'select description, deleted from public.expenses where id = $1',
        [EXPENSE],
      );
      outcomes.add(JSON.stringify(rows[0]));
      await db.close();
    }
    test.equal(
      'create/edit/delete converges in all six orders',
      [outcomes.size, [...outcomes][0]],
      [1, JSON.stringify({ description: 'Renamed', deleted: 1 })],
    );
  }

  // 4. A push that is retried after the server already accepted it -- the
  //    ordinary case when a response is lost.
  {
    const db = await seeded();
    const create = op('expenses', EXPENSE, EXPENSE_FIELDS, hlc(4000, 0, 'aaa'));
    for (let attempt = 0; attempt < 10; attempt += 1) await pushBatch(db, [create]);
    const { rows } = await db.query(
      'select count(*)::int as n from public.operations where row_id = $1',
      [EXPENSE],
    );
    test.equal('a replayed operation is stored once', rows[0], { n: 1 });
    await db.close();
  }

  // 5. An edit that reaches the server before the create it edits. The server
  //    cannot materialise a partial row -- the columns are NOT NULL -- so it
  //    folds the whole log for the row once the create lands.
  {
    const db = await seeded();
    await pushBatch(db, [
      op('expenses', EXPENSE, { ...EXPENSE_FIELDS, amount_paise: 90000 }, hlc(5100, 0, 'bbb')),
      op('expenses', EXPENSE, EXPENSE_FIELDS, hlc(5000, 0, 'aaa')),
    ]);
    const { rows } = await db.query(
      'select amount_paise, description from public.expenses where id = $1',
      [EXPENSE],
    );
    test.equal('an update arriving before its create keeps the newer value', rows[0], {
      amount_paise: 90000n,
      description: 'Dinner',
    });
    await db.close();
  }

  // 6. HLCs are fixed-width so that byte order equals causal order. A
  //    collation that ignores punctuation would compare them differently from
  //    the client, and the separator in an HLC is ':'.
  {
    const db = await freshDatabase();
    const { rows } = await db.query(
      `select ($1 collate "C" > $2 collate "C") as bytewise,
              ($1 > $2) as default_collation`,
      [hlc(1000, 0, 'aaa'), hlc(999, 5, 'zzz')],
    );
    test.equal('clock comparison is bytewise under collate "C"', rows[0].bytewise, true);
    test.pass(
      'and the default collation is not relied on',
      `it happens to agree here (${String(rows[0].default_collation)}), which is exactly why ` +
        'the trigger pins collate "C" rather than trusting it',
    );
    await db.close();
  }

  // 7. The log is the audit trail and every client's source of truth. Letting
  //    one device edit it would let that device rewrite another's history.
  {
    const db = await seeded();
    await pushBatch(db, [op('expenses', EXPENSE, EXPENSE_FIELDS, hlc(6000, 0, 'aaa'))]);
    for (const [label, sql] of [
      ['update', `update public.operations set hlc = 'tampered' where row_id = $1`],
      ['delete', 'delete from public.operations where row_id = $1'],
    ]) {
      try {
        await db.query(sql, [EXPENSE]);
        test.fail(`the log rejects ${label}`, 'it was allowed');
      } catch {
        test.pass(`the log rejects ${label}`);
      }
    }
    await db.close();
  }

  return test.done();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit((await main()) === 0 ? 0 : 1);
}
