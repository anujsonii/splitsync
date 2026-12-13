-- ---------------------------------------------------------------------------
-- Profile ownership is a property of the whole push as well
-- ---------------------------------------------------------------------------
--
-- Found on a real account, pushing a real backlog. Someone who signs in by
-- magic link and later by Google has two auth accounts, and their outbox
-- holds a link operation for each: one setting `auth_user_id` to the first,
-- one setting it to the second. Field-level last-writer-wins settles that
-- correctly -- the newer clock wins and the profile ends up owned by the
-- account they are actually signed in as.
--
-- But apply_operation() checked ownership as each operation landed, so it saw
-- the moment *between* the two: a profile claimed by the older account while
-- the caller holds the newer one. It refused, the push aborted, and the whole
-- backlog was unreachable -- over an intermediate state that no committed
-- transaction would ever show.
--
-- This is the same mistake as the group membership check and the identity
-- check before it, and it has the same answer. A question about whether a
-- write is allowed must be asked of the state the transaction *leaves*, not
-- of the state it passes through.
--
-- Security is unchanged. The check still runs, still refuses a profile owned
-- by another account, and a transaction that fails it is rolled back whole,
-- so nothing it wrote was ever visible to anyone.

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

revoke all on function public.apply_operation() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- ... and asked again at commit, where the answer is final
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

  if new.table_name = 'users' then
    -- Whatever this push did to the profile along the way, what it leaves
    -- behind must be unclaimed or the caller's own. Claiming is one-way, so a
    -- profile cannot be taken from the account that holds it.
    if not public.may_write_user_row(new.row_id) then
      raise exception 'operation %: profile % belongs to another account',
        new.op_id, new.row_id using errcode = 'insufficient_privilege';
    end if;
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
