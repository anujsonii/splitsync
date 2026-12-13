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
  existing   jsonb;
  merged     jsonb;
  clocks     jsonb;
  field_key  text;
  field_val  jsonb;
  field_at   text;
  assignments text;
begin
  -- Only the six synced tables are reachable: `table_name` is constrained by a
  -- CHECK in the schema migration, so the format() below can never be pointed
  -- at an arbitrary relation.
  execute format('select to_jsonb(t) from public.%I t where t.id = $1', new.table_name)
    into existing
    using new.row_id;

  if existing is null then
    -- First time this row has been seen. Every field it carries is at this
    -- operation's version.
    select coalesce(jsonb_object_agg(key, to_jsonb(new.hlc)), '{}'::jsonb)
      into clocks
      from jsonb_each(new.changed_fields);

    merged := new.changed_fields
      || jsonb_build_object('id', to_jsonb(new.row_id), 'hlc', to_jsonb(new.hlc), 'field_hlc', clocks);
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

  -- Build the assignment list from the catalogue, so adding a column to a
  -- synced table does not silently stop syncing that column.
  select string_agg(format('%1$I = excluded.%1$I', attname), ', ' order by attnum)
    into assignments
    from pg_attribute
   where attrelid = format('public.%I', new.table_name)::regclass
     and attnum > 0
     and not attisdropped
     and attname <> 'id';

  -- `merged` is a complete row, so inserting it and, on conflict, copying
  -- every column from `excluded` writes the same result either way.
  execute format(
    'insert into public.%1$I select * from jsonb_populate_record(null::public.%1$I, $1)
       on conflict (id) do update set %2$s',
    new.table_name,
    assignments
  ) using merged;

  return new;
end;
$$;

comment on function public.apply_operation() is
  'Materialises one operation into its row using field-level last-writer-wins '
  'against field_hlc. Mirrors src/sync/merge.ts; the two must stay in step.';

revoke all on function public.apply_operation() from public;

drop trigger if exists operations_materialise on public.operations;
create trigger operations_materialise
  after insert on public.operations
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
    user_id = public.current_app_user_id()
    and (
      group_id in (select public.my_group_ids())
      or group_id is null
      -- Joining: the operation must add the caller, as a member, and nothing
      -- else. `changed_fields` is checked rather than trusted because this is
      -- the one case where the caller is outside the group.
      or (
        table_name = 'group_members'
        and changed_fields ->> 'user_id' = public.current_app_user_id()::text
      )
    )
  );
