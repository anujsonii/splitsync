// Do the migrations run at all?
//
// The cheapest of the three suites and the one that catches the most: a typo
// in 240 lines of DDL is invisible on the page and obvious to a parser. It
// also prints what the migrations produced, which is the quickest way to see
// that a change did what it meant to.

import { pathToFileURL } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

import { SUPABASE_STUBS, migrationFiles, readMigration, reporter } from './harness.mjs';

export async function main() {
  const test = reporter('the migrations, run in order');

  const db = new PGlite();
  await db.waitReady;

  const version = await db.query('select version()');
  console.log(`  ${String(version.rows[0].version).split(',')[0]}\n`);

  // Applied through the same reporting path as the migrations, because a
  // broken stub otherwise reads as a broken migration.
  await db.exec(SUPABASE_STUBS);
  test.pass('Supabase stubs: auth schema, roles, publication');

  for (const name of await migrationFiles()) {
    const sql = await readMigration(name);
    try {
      await db.exec(sql);
      test.pass(name);
    } catch (error) {
      test.fail(name, describeFailure(error, sql));
      // Later migrations build on earlier ones, so there is nothing to learn
      // from running them against a half-built schema.
      break;
    }
  }

  if (test.failures === 0) {
    await describeSchema(db, test);
  }

  await db.close();
  return test.done();
}

/** Point at the offending line: a position is far more useful than a message. */
function describeFailure(error, sql) {
  const message = String(error.message);
  if (error.position === undefined) return message;

  const line = sql.slice(0, Number(error.position)).split('\n').length;
  const from = Math.max(0, line - 3);
  const context = sql
    .split('\n')
    .slice(from, line + 2)
    .map((text, index) => `  ${String(from + index + 1).padStart(4)} | ${text}`)
    .join('\n');
  return `${message}\nat line ${line}:\n${context}`;
}

async function describeSchema(db, test) {
  console.log('\n  What the migrations produced:');

  const tables = await db.query(`
    select tablename, rowsecurity
      from pg_tables
     where schemaname = 'public'
     order by tablename`);
  const unprotected = tables.rows.filter((row) => !row.rowsecurity).map((row) => row.tablename);
  for (const row of tables.rows) {
    console.log(`    table ${String(row.tablename).padEnd(16)} rls=${String(row.rowsecurity)}`);
  }
  if (unprotected.length > 0) {
    // There is no server: RLS is the whole authorisation layer, so a table
    // without it is readable by anyone holding the anon key -- which ships in
    // the browser bundle.
    test.fail('every table has row level security', `without it: ${unprotected.join(', ')}`);
  } else {
    test.pass('every table has row level security');
  }

  const triggers = await db.query(`
    select tgname
      from pg_trigger
     where tgrelid = 'public.operations'::regclass
       and not tgisinternal
     order by tgname`);
  const names = triggers.rows.map((row) => row.tgname);
  for (const name of names) console.log(`    trigger ${name}`);
  const expected = ['operations_authorise', 'operations_materialise', 'operations_no_update'];
  const missing = expected.filter((name) => !names.includes(name));
  if (missing.length > 0) {
    test.fail('the operations triggers are installed', `missing: ${missing.join(', ')}`);
  } else {
    test.pass('the operations triggers are installed');
  }

  const policies = await db.query(
    `select count(*)::int as n from pg_policies where schemaname = 'public'`,
  );
  console.log(`    policies ${String(policies.rows[0].n)}`);

  const functions = await db.query(`
    select p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
     order by p.proname`);
  console.log(`    functions ${functions.rows.map((row) => row.proname).join(', ')}`);

  // Per-field clocks are what make the merge converge; a table without the
  // column silently falls back to row-level last-writer-wins and loses edits.
  const clocked = await db.query(`
    select table_name
      from information_schema.columns
     where table_schema = 'public' and column_name = 'field_hlc'
     order by table_name`);
  const have = clocked.rows.map((row) => row.table_name);
  console.log(`    field_hlc on ${have.join(', ')}`);
  const wanted = ['expense_splits', 'expenses', 'group_members', 'groups', 'settlements', 'users'];
  const without = wanted.filter((name) => !have.includes(name));
  if (without.length > 0) {
    test.fail('every synced table has per-field clocks', `without: ${without.join(', ')}`);
  } else {
    test.pass('every synced table has per-field clocks');
  }
}

// `pathToFileURL`, not string concatenation: this project's folder has a space
// in its name, which a file:// URL percent-encodes.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit((await main()) === 0 ? 0 : 1);
}
