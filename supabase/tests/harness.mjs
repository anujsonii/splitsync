// Running SplitSync's migrations against a real Postgres.
//
// PGlite is Postgres compiled to WebAssembly, so these tests execute the
// project's own SQL -- the same files that get pasted into the Supabase SQL
// editor -- rather than reasoning about them. That distinction earned its
// keep: every bug these suites found was invisible on the page and fatal in
// production.
//
// What is stubbed, and why that is honest
// ---------------------------------------
// Supabase provides four things a bare Postgres does not: the `auth` schema,
// `auth.uid()` reading the request's JWT, the `anon`/`authenticated`/
// `service_role` roles, and the `supabase_realtime` publication. All four are
// stubbed below, faithfully enough that RLS behaves as it will in production:
// `auth.uid()` reads the same GUC PostgREST sets, and the tests switch to the
// `authenticated` role, so policies are enforced against them exactly as they
// are against a browser.
//
// One line is rewritten rather than stubbed: `create extension pgcrypto`,
// which PGlite does not bundle. Supabase has it, and the only thing the schema
// uses it for -- `gen_random_uuid()` -- has been core Postgres since 13, so
// skipping it changes nothing about what the migration does.
//
// What these tests cannot tell you: whether Supabase's own default privileges
// interact with migration four as intended, and whether Realtime delivers
// `operations` inserts. Those need the real project.

import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(HERE, '..', 'migrations');

export const SUPABASE_STUBS = `
create schema if not exists auth;

create table if not exists auth.users (
  id    uuid primary key default gen_random_uuid(),
  email text
);

-- PostgREST sets these GUCs from the verified JWT on every request. Reading
-- them the same way is what makes the policies testable: a test that calls
-- set_config('request.jwt.claim.sub', ...) is indistinguishable, to a policy,
-- from a signed-in browser.
create or replace function auth.uid() returns uuid
  language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

create or replace function auth.role() returns text
  language sql stable
  as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon') $$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;

grant usage on schema public, auth to anon, authenticated;
grant select on auth.users to authenticated;
`;

/** Supabase grants these to every new object in `public`. */
export const SUPABASE_GRANTS = `
grant all on all tables    in schema public to anon, authenticated;
grant all on all sequences in schema public to anon, authenticated;
`;

/** The migration files, in the order they must be applied. */
export async function migrationFiles() {
  return (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql')).sort();
}

export async function readMigration(name) {
  const sql = await readFile(join(MIGRATIONS_DIR, name), 'utf8');
  // See the note at the top of this file.
  return sql.replace(/create extension if not exists "pgcrypto";/g, '-- (pgcrypto assumed)');
}

/**
 * A fresh database with every migration applied.
 *
 * Each test case gets its own: convergence claims are only meaningful if the
 * orderings cannot contaminate one another.
 */
export async function freshDatabase() {
  const db = new PGlite();
  await db.waitReady;
  await db.exec(SUPABASE_STUBS);
  for (const name of await migrationFiles()) {
    await db.exec(await readMigration(name));
  }
  await db.exec(SUPABASE_GRANTS);
  return db;
}

/**
 * Run `body` as a signed-in end user, the way PostgREST does.
 *
 * Session-level rather than `set local`: PGlite runs each statement in its own
 * implicit transaction, so anything local is gone before the next one.
 */
export async function asUser(db, authUserId, body) {
  await db.exec(`
    set role authenticated;
    select set_config('request.jwt.claim.sub', '${authUserId}', false);
    select set_config('request.jwt.claim.role', 'authenticated', false);
  `);
  try {
    return await body();
  } finally {
    await db.exec("reset role; select set_config('request.jwt.claim.sub', '', false);");
  }
}

/** bigint columns (amount_paise) arrive as BigInt, which JSON cannot serialize. */
export const show = (value) =>
  JSON.stringify(value, (_key, inner) => (typeof inner === 'bigint' ? Number(inner) : inner));

/** A tiny reporter, so a suite reads the same whether it passes or fails. */
export function reporter(title) {
  let failures = 0;
  console.log(`\n--- ${title} ---\n`);

  return {
    pass(label, note) {
      console.log(`  PASS  ${label}`);
      if (note !== undefined) console.log(`        ${note}`);
    },
    fail(label, detail) {
      failures += 1;
      console.log(`  FAIL  ${label}`);
      if (detail !== undefined) {
        console.log(`        ${String(detail).split('\n').join('\n        ')}`);
      }
    },
    /** Deep-equality against an expected shape. */
    equal(label, actual, expected) {
      if (show(actual) === show(expected)) {
        this.pass(label);
      } else {
        this.fail(label, `expected ${show(expected)}\nactual   ${show(actual)}`);
      }
    },
    get failures() {
      return failures;
    },
    done() {
      console.log(
        failures === 0 ? `\n${title}: all checks passed.` : `\n${title}: ${failures} FAILED.`,
      );
      return failures;
    },
  };
}

/** An HLC, encoded exactly as src/sync/hlc.ts encodes one. */
export const hlc = (millis, counter, node) =>
  `${String(millis).padStart(15, '0')}:${String(counter).padStart(5, '0')}:${node}`;

/**
 * Insert operations the way SupabaseTransport.push does: one multi-row insert
 * with `on conflict (op_id) do nothing`.
 *
 * Both details matter. Batching is what exposed the policy/trigger ordering
 * bugs, because a policy is checked per row against the state the statement
 * started from. And ON CONFLICT makes Postgres apply the *select* policy as a
 * conflict check, so an operation the caller cannot read is one they cannot
 * write -- which is not obvious from reading either policy.
 */
export async function pushBatch(db, operations) {
  const tuples = [];
  const params = [];
  operations.forEach((operation, index) => {
    const base = index * 8;
    tuples.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}::jsonb, ` +
        `$${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`,
    );
    params.push(
      operation.op_id,
      operation.table_name,
      operation.row_id,
      JSON.stringify(operation.changed_fields),
      operation.hlc,
      operation.device_id,
      operation.user_id,
      operation.group_id ?? null,
    );
  });

  await db.query(
    `insert into public.operations
       (op_id, table_name, row_id, changed_fields, hlc, device_id, user_id, group_id)
     values ${tuples.join(', ')}
     on conflict (op_id) do nothing`,
    params,
  );
}
