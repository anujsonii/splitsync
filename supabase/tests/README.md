# Testing the migrations

```bash
npm run test:sql
```

These suites execute `supabase/migrations/*.sql` — the same files you paste
into the Supabase SQL editor — against [PGlite], which is Postgres compiled to
WebAssembly. No Docker, no network, no Supabase project.

## Why this exists

The migrations are the one part of SplitSync that a unit test cannot reach.
`src/sync/merge.ts` has 20 tests; `apply_operation()` reimplements the same
merge in PL/pgSQL, and the two have to agree, or a device that loads
materialised rows diverges from one that replays the log and neither is wrong
by its own rule.

Running the SQL rather than reading it found seven defects that were invisible
on the page and fatal in production, and three more turned up on the live
project once a browser was pushing to it:

| What was wrong                                                                                                                    | What it would have done                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations.group_id` referenced `groups`, but that row is _created by_ the trigger on `operations`                               | Postgres checks the key before firing the trigger, so the first operation of any group was rejected. Sync never works, at all                                                                                                                         |
| An edit arriving before its create aborted the push                                                                               | The client retries the same batch forever; sync wedges permanently                                                                                                                                                                                    |
| The materialise trigger ran `after insert`, but an insert policy is checked _before_ after-triggers                               | A group created offline syncs its first operation; every later one in the same batch is refused                                                                                                                                                       |
| A new account had no app identity until the operation the policy rejected for lacking one                                         | Nobody could ever push anything                                                                                                                                                                                                                       |
| `jsonb_populate_record` on a null record makes absent columns explicit NULLs, which suppress defaults                             | Rows silently failed NOT NULL and never materialised                                                                                                                                                                                                  |
| `ON CONFLICT DO NOTHING` makes Postgres apply the _select_ policy as a conflict check                                             | An operation you cannot read is one you cannot write. Group creation failed                                                                                                                                                                           |
| Nothing tied an operation's `row_id` to its `group_id`                                                                            | Anyone removed from a group could keep editing and deleting its expenses — they still know every row id                                                                                                                                               |
| The insert policy judged each operation on the identity, membership and profile ownership that existed when the statement _began_ | A push is one statement whose earlier rows establish what its later rows need. Found three times, on the live project, as "16 changes stuck". Fixed by moving the checks into a deferred constraint trigger that judges what the transaction _leaves_ |
| Nothing stopped a second device from trying to claim an account that already had a profile                                        | `users.auth_user_id` is unique, so signing in on a second device wedged its sync permanently — the one device where syncing is the whole point. Fixed in the client, by adopting the profile the account already owns                                 |

## The suites

| File                  | Asks                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `migrations.test.mjs` | Do the migrations run, and is every table protected?                                                  |
| `merge.test.mjs`      | Does the server's merge agree with `src/sync/merge.ts`? Same scenarios, real Postgres                 |
| `tenancy.test.mjs`    | What can a member of one group reach of another, given that they choose both `group_id` and `row_id`? |
| `identity.test.mjs`   | One person on two devices: is the naive second-device push refused, and the adopted one accepted?     |

`harness.mjs` holds the shared setup, and documents exactly what is stubbed.

## What this cannot tell you

Supabase provides four things a bare Postgres does not — the `auth` schema,
`auth.uid()`, the platform roles, and the `supabase_realtime` publication — and
the harness stubs all four. `auth.uid()` reads the same GUC PostgREST sets and
the tests switch to the `authenticated` role, so policies are enforced against
them as they will be against a browser.

Three things still need the real project:

- whether Supabase's **default privileges** interact with
  `20261213090300_lock_down_functions.sql` as intended;
- whether **`pgcrypto`** is present (the harness drops that one line, since
  `gen_random_uuid()` has been core Postgres since 13);
- whether **Realtime** delivers `operations` inserts.

[PGlite]: https://pglite.dev
