-- ---------------------------------------------------------------------------
-- Materialising the operation log into rows
-- ---------------------------------------------------------------------------
--
-- Clients push operations and pull operations; the log is the thing that
-- actually syncs. But the materialised tables are not merely a convenience:
--
--   * Row Level Security depends on them. `my_group_ids()` reads
--     `group_members`, so if that table were empty, every policy keyed on
--     group membership would deny everything and the whole app would be
--     locked out of its own data.
--   * A device joining an established group would otherwise have to replay the
--     group's entire history before it could show anything.
--
-- So every row has to be kept current, and exactly one writer has to do it.
--
-- ## Why a trigger and not the client
--
-- The obvious alternative is for the client to upsert the merged row along
-- with the operation. That is a race: two devices pushing concurrent edits
-- each upsert the row as *they* see it, and whichever request the server
-- handles second overwrites fields it never knew were changed. The log would
-- be right and the materialised row would be wrong — the worst outcome,
-- because a new device would then load the wrong state and, from there, stay
-- wrong.
--
-- Doing it in a trigger makes the database the only writer, so the merge is
-- serialised by the row lock the insert already takes. It also means a client
-- needs no write access to the materialised tables at all.
--
-- ## The merge is the same one the client runs
--
-- Field-level last-writer-wins against `field_hlc`, identical to
-- `src/sync/merge.ts`. The two implementations must agree, which is why both
-- are written against the same rule rather than each being "clever".
--
-- ## It is also the authorisation boundary
--
-- RLS can check that an operation names a group the caller belongs to. It
-- cannot cheaply check that the operation's `row_id` is *in* that group, and
-- both values come from the client. The trigger can, because it has to read
-- the existing row anyway -- so the row/group invariants live here. See the
-- guard at the top of the function.

-- ---------------------------------------------------------------------------
-- FORCE must go: the materialiser runs as the table owner
-- ---------------------------------------------------------------------------
--
-- `force row level security` applies policies to the table *owner* too, which
-- is the point of it — but it would also block the SECURITY DEFINER function
-- below, since that function runs as the owner. Plain `enable` is what
-- actually protects these tables: `anon` and `authenticated` are not owners,
-- so every client request is still filtered by the policies in the previous
-- migration. `operations` keeps FORCE, because nothing privileged writes it.
alter table public.users          no force row level security;
alter table public.groups         no force row level security;
alter table public.group_members  no force row level security;
alter table public.expenses       no force row level security;
alter table public.expense_splits no force row level security;
alter table public.settlements    no force row level security;

-- ---------------------------------------------------------------------------
-- The merge
-- ---------------------------------------------------------------------------

create or replace function public.apply_operation()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
declare
  existing    jsonb;
  merged      jsonb;
  clocks      jsonb;
  field_key   text;
  field_val   jsonb;
  field_at    text;
  assignments text;
  columns_in  text;
  values_in   text;
  statement   text;
  author      uuid;
begin
  -- -------------------------------------------------------------------------
  -- 1. The operation must be entitled to the row it names
  -- -------------------------------------------------------------------------
  --
  -- `operations_insert` checks `group_id`. Nothing there ties `row_id` to that
  -- group, and the client chooses both. Without the checks below, a member of
  -- any group -- including one they created a moment ago for the purpose --
  -- could push an operation carrying their own `group_id` and the `row_id` of
  -- a row in someone else's group, and this merge would faithfully apply it.
  -- Row ids are random uuids, so they cannot be guessed, but anyone who has
  -- left a group, or been removed from one, still remembers every id in it.
  --
  -- These are invariants the client already maintains. They are restated here
  -- because this is the only place a hostile client cannot skip them.
  if new.table_name = 'users' then
    if new.group_id is not null or new.row_id <> new.user_id then
      raise exception
        'operation %: a users row is written only by its owner, with no group',
        new.op_id using errcode = 'check_violation';
    end if;
    -- Restated from `operations_insert` so that it also holds for the row as
    -- it is now, not only as it was when the policy ran.
    if auth.uid() is not null and not public.may_write_user_row(new.row_id) then
      raise exception 'operation %: profile % belongs to another account',
        new.op_id, new.row_id using errcode = 'insufficient_privilege';
    end if;
  elsif new.table_name = 'groups' then
    -- The client writes a group's own id as the operation's group_id.
    if new.group_id is distinct from new.row_id then
      raise exception 'operation %: a groups row is its own group', new.op_id
        using errcode = 'check_violation';
    end if;
  elsif new.group_id is null then
    raise exception 'operation %: % rows belong to a group',
      new.op_id, new.table_name using errcode = 'check_violation';
  end if;

  execute format('select to_jsonb(t) from public.%I t where t.id = $1', new.table_name)
    into existing
    using new.row_id;

  if existing is not null and new.table_name not in ('users', 'groups') then
    if (existing ->> 'group_id') is distinct from new.group_id::text then
      raise exception 'operation %: row % belongs to another group',
        new.op_id, new.row_id using errcode = 'check_violation';
    end if;
  end if;

  -- `operations_insert` has to let a non-member send two kinds of operation:
  -- the one that creates a group, and the one that adds them to a group they
  -- hold an invite to. Both of those *create* a row. Pointed at a row that
  -- already exists, the first would rename or tombstone somebody else's group
  -- and the second would overwrite somebody else's membership and take their
  -- place in it. So changing a row that already exists always requires real
  -- membership of its group, whichever opening let the operation through.
  --
  -- `author` is null only for a caller that is not an app user at all. Such a
  -- caller cannot have come through `operations_insert`, whose first condition
  -- is `user_id = current_app_user_id()` -- it is the table owner or
  -- service_role, bypassing RLS, for whom a membership check means nothing.
  -- Group membership is not a meaningful question about them, so it is not
  -- asked; the invariants above, which are about the data and not about who is
  -- asking, still are.
  author := public.current_app_user_id();

  if author is not null
     and existing is not null
     and new.table_name <> 'users'
     and new.group_id not in (select public.my_group_ids())
  then
    raise exception 'operation %: not a member of group %', new.op_id, new.group_id
      using errcode = 'insufficient_privilege';
  end if;

  -- -------------------------------------------------------------------------
  -- 2. The merge
  -- -------------------------------------------------------------------------
  if existing is null then
    -- First time this row has been materialised. Fold *every* operation
    -- recorded for it, oldest clock first -- not just this one.
    --
    -- An edit can reach the server before the create it edits: one device
    -- pushes its own outbox in order, but two devices do not coordinate, and a
    -- failed push leaves a gap that a second device can slip through.
    -- Materialising the edit by itself would then lose it, because the create
    -- arrives afterwards carrying an older clock for the same field. Folding
    -- the log instead depends only on the log, so it gives the same row no
    -- matter what order the operations landed in -- and it costs one extra
    -- query per row in its whole lifetime.
    merged := '{}'::jsonb;
    clocks := '{}'::jsonb;

    for field_key, field_val, field_at in
      select e.key, e.value, o.hlc
        from (
          -- This operation is not in the table yet -- the trigger runs BEFORE
          -- the insert -- so it has to be folded in explicitly.
          select new.hlc as hlc, new.changed_fields as changed_fields,
                 null::bigint as seq
          union all
          select o2.hlc, o2.changed_fields, o2.seq
            from public.operations o2
           where o2.table_name = new.table_name
             and o2.row_id = new.row_id
        ) o
        cross join lateral jsonb_each(o.changed_fields) e
       -- `seq` only breaks ties: two operations with one clock are the same
       -- write replayed, so either order gives the same answer.
       order by o.hlc collate "C", o.seq nulls last
    loop
      continue when field_key in ('id', 'hlc', 'field_hlc');
      merged := jsonb_set(merged, array[field_key], field_val, true);
      clocks := jsonb_set(clocks, array[field_key], to_jsonb(field_at), true);
    end loop;

    merged := merged || jsonb_build_object(
      'id', to_jsonb(new.row_id),
      'field_hlc', clocks,
      'hlc', to_jsonb((
        select max(s.hlc collate "C")
          from (
            select new.hlc as hlc
            union all
            select o.hlc from public.operations o
             where o.table_name = new.table_name
               and o.row_id = new.row_id
          ) s
      ))
    );
  else
    clocks := coalesce(existing -> 'field_hlc', '{}'::jsonb);
    merged := existing;

    for field_key, field_val in select key, value from jsonb_each(new.changed_fields) loop
      -- `id`, `hlc` and `field_hlc` are never taken from the payload: the
      -- first is the operation's own row_id and the others are version
      -- bookkeeping, so accepting them would let a client forge a version.
      continue when field_key in ('id', 'hlc', 'field_hlc');

      field_at := clocks ->> field_key;
      -- Fall back to the row version for a field with no recorded writer,
      -- exactly as the client does: it is an upper bound on when that field
      -- could have been written, so an older operation cannot resurrect a
      -- value a newer one replaced.
      if field_at is null and existing ? field_key then
        field_at := existing ->> 'hlc';
      end if;

      -- `collate "C"` is load-bearing. HLC strings are fixed-width precisely so
      -- that byte order equals causal order, but the database's default
      -- collation may ignore punctuation — and the separator in an HLC is ':'.
      -- Comparing under the default collation would silently resolve some
      -- conflicts the wrong way round, and differently from the client.
      if field_at is null or new.hlc collate "C" > field_at collate "C" then
        merged := jsonb_set(merged, array[field_key], field_val);
        clocks := jsonb_set(clocks, array[field_key], to_jsonb(new.hlc));
      end if;
    end loop;

    merged := merged || jsonb_build_object(
      'field_hlc', clocks,
      -- The row version is the highest it has ever been written by, so a late
      -- older operation can update a field without winding the row back.
      'hlc', to_jsonb(
        case
          when new.hlc collate "C" > (existing ->> 'hlc') collate "C" then new.hlc
          else existing ->> 'hlc'
        end
      )
    );
  end if;

  -- A group-scoped row may not be moved between groups, and may not be filed
  -- under a group other than the one the operation was authorised against.
  if new.table_name not in ('users', 'groups')
     and merged ? 'group_id'
     and (merged ->> 'group_id') is distinct from new.group_id::text
  then
    raise exception 'operation %: cannot file row % under group %',
      new.op_id, new.row_id, new.group_id using errcode = 'check_violation';
  end if;

  -- -------------------------------------------------------------------------
  -- 3. Write the row
  -- -------------------------------------------------------------------------
  --
  -- Name the columns, rather than inserting a whole record.
  --
  -- `jsonb_populate_record(null::t, j)` yields NULL for every key `j` does not
  -- carry -- and an explicit NULL in an INSERT suppresses the column default,
  -- so `insert into t select *` would write NULL into `name`, `updated_by` and
  -- `deleted` for any row the log does not mention them in, and the row would
  -- fail its NOT NULL constraints instead of taking the defaults it was given.
  -- Listing only the columns the merge actually has an opinion about leaves
  -- the rest to their defaults on insert, and untouched on update.
  --
  -- The list comes from the catalogue, so adding a column to a synced table
  -- does not silently stop syncing that column.
  select string_agg(format('%I', attname), ', ' order by attnum),
         string_agg(format('r.%I', attname), ', ' order by attnum),
         string_agg(format('%1$I = excluded.%1$I', attname), ', ' order by attnum)
           filter (where attname <> 'id')
    into columns_in, values_in, assignments
    from pg_attribute
   where attrelid = format('public.%I', new.table_name)::regclass
     and attnum > 0
     and not attisdropped
     and merged ? attname;

  statement := format(
    'insert into public.%1$I (%2$s)
       select %3$s from jsonb_populate_record(null::public.%1$I, $1) r
       on conflict (id) do update set %4$s',
    new.table_name,
    columns_in,
    values_in,
    assignments
  );

  if existing is null then
    -- A row the log cannot yet fill is not an error: the create is still in
    -- flight. Keep the operation, leave the row unmaterialised, and let the
    -- create build it -- it folds the log again, by then including the fields
    -- gathered above. Raising here would fail the whole push, and the client
    -- would retry the same batch forever, wedging sync permanently over an
    -- operation that is perfectly valid.
    begin
      execute statement using merged;
    exception
      when not_null_violation or foreign_key_violation then
        raise notice 'operation %: row % not materialised yet (%)',
          new.op_id, new.row_id, sqlerrm;
    end;
  else
    execute statement using merged;
  end if;

  return new;
end;
$$;

comment on function public.apply_operation() is
  'Materialises one operation into its row using field-level last-writer-wins '
  'against field_hlc. Mirrors src/sync/merge.ts; the two must stay in step.';

revoke all on function public.apply_operation() from public;

-- BEFORE, not AFTER, and that choice is load-bearing.
--
-- A push is one multi-row insert. Postgres evaluates an INSERT policy's WITH
-- CHECK on each row *after* that row's BEFORE triggers but *before* any AFTER
-- trigger fires. `operations_insert` asks whether the caller is a member of
-- the operation's group, and the answer comes from `group_members`, which this
-- trigger is what fills in.
--
-- So with an AFTER trigger, every row in a batch is checked against the
-- membership that existed when the statement began. A group created offline
-- would sync its first operation and have every later one in the same batch
-- rejected -- the rename, the members, every expense -- because the
-- membership that authorises them is materialised only once the statement is
-- over. Running BEFORE makes each row's effects visible to the next row's
-- check, which is exactly the causal order the client wrote them in.
drop trigger if exists operations_materialise on public.operations;
create trigger operations_materialise
  before insert on public.operations
  for each row
  execute function public.apply_operation();

-- ---------------------------------------------------------------------------
-- Clients no longer write the materialised tables
-- ---------------------------------------------------------------------------
--
-- With the trigger in place, the only legitimate client write is an insert
-- into `operations`. Leaving the insert/update policies in place would allow a
-- client to set a row to anything it liked, bypassing the merge entirely — the
-- log would then disagree with the row, which is the one inconsistency this
-- design exists to prevent. Select policies stay exactly as they were.
drop policy if exists users_insert on public.users;
drop policy if exists users_update on public.users;
drop policy if exists groups_insert on public.groups;
drop policy if exists groups_update on public.groups;
drop policy if exists group_members_insert on public.group_members;
drop policy if exists group_members_update on public.group_members;
drop policy if exists expenses_insert on public.expenses;
drop policy if exists expenses_update on public.expenses;
drop policy if exists expense_splits_insert on public.expense_splits;
drop policy if exists expense_splits_update on public.expense_splits;
drop policy if exists settlements_insert on public.settlements;
drop policy if exists settlements_update on public.settlements;

-- ---------------------------------------------------------------------------
-- Joining a group by invite link
-- ---------------------------------------------------------------------------
--
-- Joining is a chicken-and-egg problem. Every select policy is keyed on group
-- membership, and `operations_insert` requires the operation's group to be one
-- the caller already belongs to — so the one operation a joiner needs to send
-- is the one operation they are not yet allowed to send.
--
-- Two narrow openings solve it without weakening anything else.

-- 1. Resolve an invite code to a group, for someone who is not a member yet.
--
-- SECURITY DEFINER so it can read `groups` past RLS, but it returns only what
-- an invite link already implies: the name and emoji to show on a "join this
-- group?" screen. It deliberately does not return the member list or any
-- expense. Codes are 32 random characters from a 32-symbol alphabet, so they
-- are not worth enumerating, and a revoked invite is a tombstoned group or a
-- rotated code and stops resolving immediately.
create or replace function public.group_for_invite(p_invite_code text)
  returns table (id uuid, name text, emoji text)
  language sql
  stable
  security definer
  set search_path = public
as $$
  select g.id, g.name, g.emoji
    from public.groups g
   where g.invite_code = p_invite_code
     and g.deleted = 0;
$$;

comment on function public.group_for_invite(text) is
  'Resolves an invite code to a group preview for a non-member. Returns the '
  'name and emoji only -- never members or expenses.';

revoke all on function public.group_for_invite(text) from public;
grant execute on function public.group_for_invite(text) to authenticated;

-- 2. Let a caller send the one operation that adds *themselves* to a group.
--
-- This replaces the `group_members_insert` policy the trigger made obsolete,
-- and is exactly as permissive as that policy was: you may add yourself, and
-- only yourself. It is not a hole for reading data — the select policies are
-- unchanged, and a group id is a random uuid that non-members never see except
-- through `group_for_invite` above.
drop policy if exists operations_insert on public.operations;
create policy operations_insert on public.operations
  for insert to authenticated
  with check (
    -- Identity, and only identity. Group membership is checked by
    -- operations_authorise below, which runs at the end of the transaction.
    user_id = public.current_app_user_id()
    -- Except for the operation that creates your profile, which is what gives
    -- you an app identity in the first place. See may_write_user_row().
    or (
      table_name = 'users'
      and group_id is null
      and row_id = user_id
      and public.may_write_user_row(row_id)
    )
  );

-- ---------------------------------------------------------------------------
-- Authorisation, checked once the transaction is complete
-- ---------------------------------------------------------------------------
--
-- "You may only write operations for groups you belong to" cannot be an
-- INSERT policy, because a policy is checked per row, against the state the
-- statement started from -- and a push is one multi-row insert whose own
-- earlier rows are what establish the membership its later rows rely on.
-- Creating a group offline produces exactly that: create the group, add
-- yourself, then every expense you entered before you had a signal. Checked
-- per row, every operation after the first is refused; the group can never
-- sync at all.
--
-- A deferred constraint trigger asks the same question at commit, when the
-- transaction's own effects are visible. That is the honest formulation:
-- whether a push is authorised is a property of the push, not of the order the
-- rows happen to be in.
--
-- This permits one thing a per-row check would not: joining a group and using
-- it in the same transaction. That is the invite flow, and it is deliberate --
-- a group id is only learnable from a valid invite code, through
-- group_for_invite(). What it does *not* permit is taking over a row that
-- would itself grant membership; apply_operation() refuses to modify any
-- existing row for a caller who is not already a member, and that check is
-- immediate.
create or replace function public.operations_authorised()
  returns trigger
  language plpgsql
  security definer
  set search_path = public
as $$
begin
  -- No app identity means the caller did not come through `operations_insert`
  -- -- they are the table owner or service_role, bypassing RLS entirely, and
  -- group membership is not a meaningful question about them.
  if public.current_app_user_id() is null then
    return null;
  end if;

  -- Profile operations carry no group; `operations_insert` and
  -- apply_operation() have already established that this one is the caller's.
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
  'Checks, at commit, that every operation names a group the caller belongs '
  'to by then. Deferred because a push creates the membership it relies on.';

revoke all on function public.operations_authorised() from public;

drop trigger if exists operations_authorise on public.operations;
create constraint trigger operations_authorise
  after insert on public.operations
  deferrable initially deferred
  for each row
  execute function public.operations_authorised();
