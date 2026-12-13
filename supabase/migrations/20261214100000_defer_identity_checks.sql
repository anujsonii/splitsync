-- ---------------------------------------------------------------------------
-- Identity is also a property of the whole push
-- ---------------------------------------------------------------------------
--
-- 20261213090200 deferred the *membership* check to commit, because a push
-- creates the membership its later operations rely on. The same is true of
-- identity, and for a reason that only shows up on the path this app is built
-- for: offline first.
--
-- A device writes its profile row the moment it is opened, long before anyone
-- signs in, and from then on everything -- groups, members, expenses,
-- settlements -- is attributed to that local profile id. Signing in happens
-- whenever the person gets round to it, and produces one more operation:
-- the one that sets `auth_user_id`, linking the profile to the account.
--
-- The outbox is strictly ordered, so that linking operation is *last*. But
-- `current_app_user_id()` resolves a profile *from* `auth_user_id`, so until
-- that last operation is applied the caller has no app identity -- and a
-- per-row policy rejected every operation ahead of it. A day of offline use
-- could never be synced: the push failed, retried, failed identically, and
-- the client gave up. Exactly the history the app exists to keep is the
-- history it could not upload.
--
-- So identity moves to where membership already is: checked once, at commit,
-- against the state the transaction leaves behind.
--
-- What stays immediate is the one thing that does not depend on the
-- transaction: an operation must be attributed to a profile the caller is
-- allowed to write -- one that is unclaimed, or already theirs. That is
-- enough to keep the table from being a free-for-all between the insert and
-- the commit, and it cannot be satisfied by pointing at somebody else's
-- account, because claiming is one-way.

-- ---------------------------------------------------------------------------
-- Reading
-- ---------------------------------------------------------------------------
--
-- Widened for the same reason, and not optional: `ON CONFLICT DO NOTHING` --
-- how a push stays idempotent -- makes Postgres apply this policy as a
-- conflict check on every row it inserts. An operation the caller cannot read
-- is one they cannot write, so a read rule that needs an app identity would
-- block the push just as surely as the insert rule did.
--
-- `may_write_user_row(user_id)` is true for an unclaimed profile, which means
-- operations authored by a profile that has not reached the server yet are
-- readable by any signed-in caller who can name it. Naming it means guessing
-- a random uuid, and the only thing behind it is a display name and an email
-- on a device that has never synced.
drop policy if exists operations_select on public.operations;
create policy operations_select on public.operations
  for select to authenticated
  using (
    group_id in (select public.my_group_ids())
    or user_id = public.current_app_user_id()
    -- Your own operations, from before you had an identity to be known by.
    or public.may_write_user_row(user_id)
  );

-- ---------------------------------------------------------------------------
-- Writing
-- ---------------------------------------------------------------------------
drop policy if exists operations_insert on public.operations;
create policy operations_insert on public.operations
  for insert to authenticated
  with check (
    -- The only question answerable without the transaction's own effects:
    -- is this operation attributed to a profile you may write?
    public.may_write_user_row(user_id)
  );

-- ---------------------------------------------------------------------------
-- And the real check, at commit
-- ---------------------------------------------------------------------------
create or replace function public.operations_authorised()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  author uuid;
begin
  -- `auth.uid()` is null only for a caller who is not an end user at all: the
  -- table owner or service_role, bypassing RLS. Distinguishing on auth.uid()
  -- rather than on the app identity matters -- a signed-in caller who never
  -- links a profile would otherwise skip every check below simply by staying
  -- anonymous to the app.
  if auth.uid() is null then
    return null;
  end if;

  author := public.current_app_user_id();

  if author is null then
    raise exception
      'operation %: this account has no profile on the server yet -- the '
      'operation that links one must be part of this push',
      new.op_id using errcode = 'insufficient_privilege';
  end if;

  if new.user_id <> author then
    raise exception 'operation %: attributed to another user', new.op_id
      using errcode = 'insufficient_privilege';
  end if;

  -- A profile belongs to no group; apply_operation() has already established
  -- that this one is the caller's own row.
  if new.table_name = 'users' then
    return null;
  end if;

  if new.group_id in (select public.my_group_ids()) then
    return null;
  end if;

  raise exception 'operation %: not a member of group %', new.op_id, new.group_id
    using errcode = 'insufficient_privilege';
end;
$$;

comment on function public.operations_authorised() is
  'Checks, at commit, that every operation is the caller''s own and names a '
  'group they belong to by then. Deferred because a push establishes both.';

revoke all on function public.operations_authorised() from public, anon, authenticated;
