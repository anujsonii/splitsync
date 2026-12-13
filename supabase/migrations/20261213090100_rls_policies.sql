-- SplitSync: Row Level Security.
--
-- There is no server in this app. The browser talks to Postgres directly with
-- the anon key, so RLS *is* the authorisation layer — if a policy is wrong,
-- anyone can read any group's expenses. Everything below is written on that
-- assumption.
--
-- The rule in one line: you may read and write rows of groups you are a
-- member of, and nothing else.

-- ---------------------------------------------------------------------------
-- Identity helpers
-- ---------------------------------------------------------------------------

-- Maps the Supabase auth user to the app's own user id.
--
-- They differ by design: the app creates its user row offline, before any
-- account exists, and group_members already reference it. See the users table
-- comment in the schema migration.
create or replace function public.current_app_user_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select u.id from public.users u where u.auth_user_id = auth.uid() limit 1;
$$;

-- The groups the caller belongs to.
--
-- SECURITY DEFINER is load-bearing. The policies on group_members need to ask
-- "which groups is this user in?", which is itself a query against
-- group_members — and a policy that queries its own table recurses infinitely.
-- Running this function as its owner bypasses RLS for that one lookup, which
-- is safe because it only ever returns groups belonging to the *calling* user.
create or replace function public.my_group_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select gm.group_id
  from public.group_members gm
  where gm.user_id = public.current_app_user_id()
    and gm.deleted = 0;
$$;

-- Whether the caller may write a given profile row.
--
--
-- A chicken-and-egg: `current_app_user_id()` resolves a users row *from*
-- `auth_user_id`, so before that row reaches the server a signed-in caller has
-- no app identity, and a policy keyed on one would reject the very operation
-- that gives them it. A device also writes its users row offline, before any
-- account exists, so the operation that creates the row carries no
-- `auth_user_id` at all -- the later sign-in operation adds it. Both have to
-- be accepted.
--
-- The rule that covers all of it: a users row may be written while it is
-- unclaimed, and after that only by the account that claimed it. Claiming is
-- one-way, so a row cannot be taken from its owner.
create or replace function public.may_write_user_row(p_row_id uuid)
  returns boolean
  language sql
  stable
  security definer
  set search_path = public
as $$
  select auth.uid() is not null
     and not exists (
       select 1
         from public.users u
        where u.id = p_row_id
          and u.auth_user_id is not null
          and u.auth_user_id <> auth.uid()
     );
$$;

comment on function public.may_write_user_row(uuid) is
  'True when the given users row is unclaimed, or claimed by the caller. '
  'Claiming is one-way, so a profile cannot be taken over.';

revoke all on function public.may_write_user_row(uuid) from public;
grant execute on function public.may_write_user_row(uuid) to authenticated;

revoke all on function public.current_app_user_id() from public;
revoke all on function public.my_group_ids() from public;
grant execute on function public.current_app_user_id() to authenticated;
grant execute on function public.my_group_ids() to authenticated;

-- ---------------------------------------------------------------------------
-- Enable RLS everywhere
-- ---------------------------------------------------------------------------

alter table public.users          enable row level security;
alter table public.groups         enable row level security;
alter table public.group_members  enable row level security;
alter table public.expenses       enable row level security;
alter table public.expense_splits enable row level security;
alter table public.settlements    enable row level security;
alter table public.operations     enable row level security;

-- Force it for the table owner too, so a future SECURITY DEFINER function
-- cannot accidentally sidestep these policies.
alter table public.users          force row level security;
alter table public.groups         force row level security;
alter table public.group_members  force row level security;
alter table public.expenses       force row level security;
alter table public.expense_splits force row level security;
alter table public.settlements    force row level security;
alter table public.operations     force row level security;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------

-- You can see yourself, and anyone who shares a group with you — needed to
-- show names and to read a payee's UPI ID on the settle-up screen.
drop policy if exists users_select on public.users;
create policy users_select on public.users
  for select to authenticated
  using (
    auth_user_id = auth.uid()
    or id in (
      select gm.user_id
      from public.group_members gm
      where gm.group_id in (select public.my_group_ids())
        and gm.user_id is not null
    )
  );

-- You may only create or edit your own row, and only one claiming your own
-- auth account.
drop policy if exists users_insert on public.users;
create policy users_insert on public.users
  for insert to authenticated
  with check (auth_user_id = auth.uid());

drop policy if exists users_update on public.users;
create policy users_update on public.users
  for update to authenticated
  using (auth_user_id = auth.uid())
  with check (auth_user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- groups
-- ---------------------------------------------------------------------------

drop policy if exists groups_select on public.groups;
create policy groups_select on public.groups
  for select to authenticated
  using (id in (select public.my_group_ids()));

-- Creating a group is allowed for anyone signed in; the membership row that
-- makes it yours is written in the same batch by the client.
drop policy if exists groups_insert on public.groups;
create policy groups_insert on public.groups
  for insert to authenticated
  with check (created_by = public.current_app_user_id());

drop policy if exists groups_update on public.groups;
create policy groups_update on public.groups
  for update to authenticated
  using (id in (select public.my_group_ids()))
  with check (id in (select public.my_group_ids()));

-- No delete policy anywhere: deletion is a tombstone (`deleted = 1`) written
-- through update, because a hard delete cannot sync.

-- ---------------------------------------------------------------------------
-- group_members
-- ---------------------------------------------------------------------------

drop policy if exists group_members_select on public.group_members;
create policy group_members_select on public.group_members
  for select to authenticated
  using (group_id in (select public.my_group_ids()));

-- Two ways to legitimately insert a membership row: you are already in the
-- group and are adding someone, or you are adding *yourself* to a group — the
-- second case is how joining by invite link works, and how the creator's own
-- first membership row is written.
drop policy if exists group_members_insert on public.group_members;
create policy group_members_insert on public.group_members
  for insert to authenticated
  with check (
    group_id in (select public.my_group_ids())
    or user_id = public.current_app_user_id()
  );

drop policy if exists group_members_update on public.group_members;
create policy group_members_update on public.group_members
  for update to authenticated
  using (group_id in (select public.my_group_ids()))
  with check (group_id in (select public.my_group_ids()));

-- ---------------------------------------------------------------------------
-- expenses, expense_splits, settlements
-- ---------------------------------------------------------------------------

-- All three follow the same shape: membership of the row's group, checked on
-- both sides of an update so a row cannot be moved into a group you are not
-- in.

drop policy if exists expenses_select on public.expenses;
create policy expenses_select on public.expenses
  for select to authenticated
  using (group_id in (select public.my_group_ids()));

drop policy if exists expenses_insert on public.expenses;
create policy expenses_insert on public.expenses
  for insert to authenticated
  with check (group_id in (select public.my_group_ids()));

drop policy if exists expenses_update on public.expenses;
create policy expenses_update on public.expenses
  for update to authenticated
  using (group_id in (select public.my_group_ids()))
  with check (group_id in (select public.my_group_ids()));

drop policy if exists expense_splits_select on public.expense_splits;
create policy expense_splits_select on public.expense_splits
  for select to authenticated
  using (group_id in (select public.my_group_ids()));

drop policy if exists expense_splits_insert on public.expense_splits;
create policy expense_splits_insert on public.expense_splits
  for insert to authenticated
  with check (group_id in (select public.my_group_ids()));

drop policy if exists expense_splits_update on public.expense_splits;
create policy expense_splits_update on public.expense_splits
  for update to authenticated
  using (group_id in (select public.my_group_ids()))
  with check (group_id in (select public.my_group_ids()));

drop policy if exists settlements_select on public.settlements;
create policy settlements_select on public.settlements
  for select to authenticated
  using (group_id in (select public.my_group_ids()));

drop policy if exists settlements_insert on public.settlements;
create policy settlements_insert on public.settlements
  for insert to authenticated
  with check (group_id in (select public.my_group_ids()));

drop policy if exists settlements_update on public.settlements;
create policy settlements_update on public.settlements
  for update to authenticated
  using (group_id in (select public.my_group_ids()))
  with check (group_id in (select public.my_group_ids()));

-- ---------------------------------------------------------------------------
-- operations
-- ---------------------------------------------------------------------------

-- You read the log for your groups (plus your own account-level operations),
-- which is exactly what the pull cursor walks.
drop policy if exists operations_select on public.operations;
create policy operations_select on public.operations
  for select to authenticated
  using (
    group_id in (select public.my_group_ids())
    -- Your own operations, whatever they are about: you wrote them, so you can
    -- read them back.
    --
    -- This clause is not a convenience. `ON CONFLICT DO NOTHING` -- which is
    -- how a push stays idempotent -- makes Postgres apply this policy as a
    -- conflict check on every row it inserts, so an operation the caller
    -- cannot *read* is an operation they cannot *write*. Membership cannot
    -- answer the question at the two moments that matter: the operation that
    -- creates a group (you are not in it until the operation after), and the
    -- operation that creates your profile (you have no app identity until it
    -- lands). Without this, no group could ever be created.
    or user_id = public.current_app_user_id()
    -- And the profile operations of a caller who has no app identity yet.
    or (
      table_name = 'users'
      and group_id is null
      and row_id = user_id
      and public.may_write_user_row(row_id)
    )
  );

-- An operation must be attributed to the caller: without this check, a member
-- of a group could forge operations in someone else's name.
drop policy if exists operations_insert on public.operations;
create policy operations_insert on public.operations
  for insert to authenticated
  with check (
    user_id = public.current_app_user_id()
    and (
      group_id in (select public.my_group_ids())
      or group_id is null
    )
  );

-- No update or delete policy: the trigger in the schema migration rejects
-- both, and the absence of a policy means RLS refuses them first.
