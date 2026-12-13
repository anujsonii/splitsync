# Setting up Supabase

Everything here is on Supabase's free tier. The app works without any of it —
this is what turns on sync across devices and sharing groups with other
people.

Budget about 15 minutes.

---

## 1. Create the project

1. Go to <https://supabase.com> and sign in (GitHub login is quickest).
2. **New project**.
   - **Name**: `splitsync`
   - **Database Password**: generate one and save it in your password manager.
     You will not need it for this app, but you cannot retrieve it later.
   - **Region**: pick the closest to your users — for India, `ap-south-1
(Mumbai)`. Region cannot be changed afterwards, and it is the single
     biggest factor in how fast sync feels.
3. Wait for provisioning (~2 minutes).

## 2. Run the migrations

1. In the left sidebar: **SQL Editor** → **New query**.
2. Open `supabase/migrations/20261213090000_initial_schema.sql` from this repo,
   paste the whole file in, and press **Run**.
   You should see `Success. No rows returned`.
3. **New query** again. Paste
   `supabase/migrations/20261213090100_rls_policies.sql` and **Run**.
4. **New query** once more. Paste
   `supabase/migrations/20261213090200_materialise_operations.sql` and **Run**.
5. And once more for each of the remaining three, in this order:
   - `20261213090300_lock_down_functions.sql`
   - `20261214100000_defer_identity_checks.sql`
   - `20261214110000_defer_profile_ownership.sql`

Run them in that order. The policies reference tables the first file creates,
the third file replaces policies the second one defines, the fourth adjusts
privileges on functions the earlier ones create, and the last two replace
checks the third one installed.

What the third migration does is worth knowing, because it is where sync
actually becomes safe: it installs a trigger that turns each pushed operation
into a row, using the same field-level merge the client runs. That makes the
database the only writer of those rows, so two people editing the same expense
at the same moment cannot overwrite each other. It then removes the clients'
direct insert and update access to those tables, because with the trigger in
place any direct write would bypass the merge.

The fourth migration exists because of a Supabase default that is easy to
miss: the platform grants `EXECUTE` on every new function in `public` to
`anon` directly, and `revoke ... from public` does not remove a direct grant.
Without it, the helper functions behind the policies are callable over
`/rest/v1/rpc/` without signing in.

The fifth and sixth are one correction made twice, and they are the most
interesting thing in this directory. A push is a _single multi-row insert_
whose earlier rows establish the identity, profile ownership and group
membership that its later rows depend on. An insert policy is evaluated per
row against the state the statement began in, so it refused every operation
after the first — a new account could not sign in, a group created offline
could not sync, and a person who signed in twice had their queue wedged
permanently. Both migrations move the check into a `DEFERRABLE INITIALLY
DEFERRED` constraint trigger, which asks the question of the state the
transaction _leaves_ rather than one it passes through.

> Prefer the CLI? `npx supabase link --project-ref <ref>` then
> `npx supabase db push` applies all six in order.

### Check it worked

**Table Editor** should list `users`, `groups`, `group_members`, `expenses`,
`expense_splits`, `settlements` and `operations`.

Then run this in the SQL Editor — every row must say `true`:

```sql
select tablename, rowsecurity
from pg_tables
where schemaname = 'public'
order by tablename;
```

If any table shows `false`, the second migration did not finish. Re-run it.

Then confirm the materialiser is in place:

```sql
select tgname, tgenabled
from pg_trigger
where tgrelid = 'public.operations'::regclass
  and not tgisinternal;
```

You should see three, all enabled (`O` or `A`):

| Trigger                  | Why it matters                                                                                                                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations_materialise` | Turns each pushed operation into a row. Without it no row is ever written on the server — and because Row Level Security is keyed on `group_members`, which would stay empty, every request would then be denied. |
| `operations_authorise`   | Checks at commit that every operation names a group you belong to. Deferred, because a push creates the membership its later rows rely on.                                                                        |
| `operations_no_update`   | Keeps the log append-only.                                                                                                                                                                                        |

> **These migrations run on every commit, and have been run against a real
> project.** `npm run test:sql` executes all six end to end against PostgreSQL
> in WebAssembly ([PGlite]) — with the `auth` schema, `auth.uid()` and the
> platform roles stubbed in — and then pushes operations through them as a
> signed-in client would. That suite found seven defects that reading the SQL
> did not; `supabase/tests/README.md` lists them. Three more turned up only on
> a live project, and each is now pinned by a test in that suite.
>
> Nothing is lost if a statement fails: a failed migration leaves the project
> untouched.

[PGlite]: https://pglite.dev

## 3. Get your keys

**Project Settings** (gear icon) → **API**:

- **Project URL** → `VITE_SUPABASE_URL`
- **Project API keys → `anon` `public`** → `VITE_SUPABASE_ANON_KEY`

In the repo root:

```bash
cp .env.example .env
```

and paste both values in. Then restart `npm run dev` — Vite only reads `.env`
at startup.

> **Never copy the `service_role` key.** It ignores Row Level Security
> entirely. It belongs on a server, and this app does not have one. The `anon`
> key is safe in a browser bundle precisely because RLS constrains it.
>
> `.env` is in `.gitignore`. Keep it that way.

## 4. Turn on email sign-in (magic link)

**Authentication** → **Sign In / Providers**:

1. **Email** should already be enabled. Open it and confirm
   **Enable Email provider** is on.
2. Turn **Confirm email** ON.
3. Leave **Enable email OTP** on — that is the magic link.

**Authentication** → **URL Configuration**:

- **Site URL**: `http://localhost:5173` while developing.
- **Redirect URLs**: add both
  - `http://localhost:5173`
  - your production URL once you deploy (e.g. `https://splitsync.vercel.app`)

A sign-in link that is not on this list is rejected, which is the most common
reason magic links fail.

> The free tier sends a limited number of emails per hour from a shared
> address, and they often land in spam. That is fine for development. For real
> use, set up a custom SMTP provider under **Project Settings → Auth → SMTP
> Settings** (Resend and Brevo both have free tiers).

## 5. Turn on Google sign-in (optional)

Skip this if you only want magic links — the app handles either.

**In Google Cloud Console** (<https://console.cloud.google.com>):

1. Create a project, then **APIs & Services** → **OAuth consent screen**.
   - User type **External**, fill in app name and your email, **Save**.
   - While the app is in _Testing_, add your own Google account under **Test
     users**, or sign-in will be refused.
2. **Credentials** → **Create Credentials** → **OAuth client ID**.
   - Application type: **Web application**
   - **Authorised JavaScript origins**: `http://localhost:5173`
   - **Authorised redirect URIs**: paste the callback URL Supabase shows you in
     the next step — it looks like
     `https://<project-ref>.supabase.co/auth/v1/callback`
3. Copy the **Client ID** and **Client secret**.

**In Supabase**: **Authentication** → **Sign In / Providers** → **Google** →
enable, paste the client ID and secret, **Save**.

## 6. Turn on Realtime

Sync works without this — the engine polls every 30 seconds and syncs on every
write. Realtime just makes other devices update instantly.

**Database** → **Replication** → select the `supabase_realtime` publication and
add the `operations` table.

Or in the SQL Editor:

```sql
alter publication supabase_realtime add table public.operations;
```

Only `operations` needs it. The materialised tables are derived from the log,
so subscribing to them too would deliver every change twice.

## 7. Verify end to end

1. `npm run dev`, open the app, go to **Account**.
2. The "Sync is not set up" notice should be gone, replaced by the sign-in
   panel. If it is not, `.env` was not picked up — restart the dev server.
3. Sign in with your email, click the link in the message.
4. Create a group and add an expense.
5. In Supabase → **Table Editor** → `operations`, you should see one row per
   change, newest at the bottom.

If `operations` stays empty, open the browser console: an RLS rejection shows
as a `42501` error, and almost always means the `users` row was not linked to
the auth account — sign out and back in once.

## Costs

Free tier covers this project comfortably: 500 MB database, 50,000 monthly
active users, 2 GB bandwidth. Projects pause after 7 days of inactivity and
resume on the next request — the first load after a pause is slow, and
everything still works offline while it wakes up.
