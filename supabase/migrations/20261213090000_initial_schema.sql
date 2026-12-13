-- SplitSync: core schema.
--
-- These tables mirror the Dexie tables in src/db/types.ts field for field, on
-- purpose: an operation's `changed_fields` is applied to either side without
-- translation, so a rename here that is not made there silently stops syncing
-- that column.
--
-- Conventions, all matching the client:
--   * snake_case column names
--   * `hlc` is the row's version — the highest HLC ever written to it. It
--     orders the activity feed; it is NOT what conflict resolution compares.
--   * `field_hlc` maps each column name to the HLC of the write that last
--     set it. The merge is field-level, so this is what it compares. A
--     single version per row cannot express "her amount is newer but his
--     description is newer still" — and worse, it is not convergent: a
--     late-arriving older write has no sound way to tell which columns it
--     may still fill in, so replaying one history in two different orders
--     can end differently. See src/sync/merge.ts.
--   * `updated_at` is for display and ordering only, and is never compared
--   * `deleted` is a tombstone flag — rows are never hard-deleted, because a
--     device that was offline cannot learn about a row that simply vanished
--   * ids are generated on the client, so a group created on a plane already
--     has its final id and nothing needs rewriting at sync time

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------

-- `id` is the client-generated id, NOT auth.users.id.
--
-- This matters: the app creates a local user row before anyone has signed in,
-- and group_members rows already point at it. If signing in replaced that id
-- with the Supabase auth id, every foreign key created offline would break.
-- Instead the auth account is *linked* through auth_user_id.
create table if not exists public.users (
  id            uuid primary key,
  auth_user_id  uuid unique references auth.users (id) on delete set null,
  name          text        not null default '',
  email         text,
  upi_id        text,
  avatar_url    text,
  hlc           text        not null,
  field_hlc     jsonb        not null default '{}'::jsonb,
  updated_by    text        not null default '',
  updated_at    timestamptz not null default now(),
  deleted       smallint    not null default 0 check (deleted in (0, 1))
);

create index if not exists users_auth_user_id_idx on public.users (auth_user_id);

-- ---------------------------------------------------------------------------
-- groups
-- ---------------------------------------------------------------------------

create table if not exists public.groups (
  id           uuid primary key,
  name         text        not null,
  emoji        text        not null default '🧾',
  created_by   uuid        not null,
  created_at   timestamptz not null default now(),
  invite_code  text        not null,
  hlc          text        not null,
  field_hlc    jsonb        not null default '{}'::jsonb,
  updated_by   text        not null default '',
  updated_at   timestamptz not null default now(),
  deleted      smallint    not null default 0 check (deleted in (0, 1))
);

-- Invite codes are looked up by anyone following a link, so they must be
-- unique among groups that still exist.
create unique index if not exists groups_invite_code_key
  on public.groups (invite_code)
  where deleted = 0;

-- ---------------------------------------------------------------------------
-- group_members
-- ---------------------------------------------------------------------------

-- A member is a seat in a group, not a person with an account. Most people in
-- a group will never install the app, so `user_id` is nullable and a guest is
-- just a name. Expenses reference group_members.id, never users.id, so a guest
-- can later be claimed by a real account without touching any expense.
create table if not exists public.group_members (
  id          uuid primary key,
  group_id    uuid        not null references public.groups (id) on delete cascade,
  user_id     uuid        references public.users (id) on delete set null,
  guest_name  text,
  email       text,
  joined_at   timestamptz not null default now(),
  hlc         text        not null,
  field_hlc   jsonb        not null default '{}'::jsonb,
  updated_by  text        not null default '',
  updated_at  timestamptz not null default now(),
  deleted     smallint    not null default 0 check (deleted in (0, 1)),

  -- Exactly one of "has an account" and "is a guest" must hold.
  constraint group_members_identified
    check (user_id is not null or guest_name is not null or email is not null)
);

create index if not exists group_members_group_idx on public.group_members (group_id);
create index if not exists group_members_user_idx  on public.group_members (user_id);

-- One seat per person per group.
create unique index if not exists group_members_unique_user
  on public.group_members (group_id, user_id)
  where user_id is not null and deleted = 0;

-- ---------------------------------------------------------------------------
-- expenses
-- ---------------------------------------------------------------------------

create table if not exists public.expenses (
  id                 uuid primary key,
  group_id           uuid        not null references public.groups (id) on delete cascade,
  description        text        not null default '',
  -- Integer paise. Never a float: 0.1 + 0.2 <> 0.3 in binary floating point,
  -- and in a splitter those lost fractions become a group that cannot settle.
  amount_paise       bigint      not null check (amount_paise >= 0),
  currency           text        not null default 'INR' check (currency = 'INR'),
  paid_by_member_id  uuid        not null references public.group_members (id) on delete cascade,
  split_type         text        not null
    check (split_type in ('equal', 'exact', 'percent', 'shares', 'itemized')),
  date               date        not null,
  category           text        not null default 'other'
    check (category in ('food', 'travel', 'rent', 'shopping', 'other')),
  -- Local blob reference only; receipt images are never uploaded.
  receipt_image      text,
  created_by         uuid        not null,
  created_at         timestamptz not null default now(),
  hlc                text        not null,
  field_hlc          jsonb        not null default '{}'::jsonb,
  updated_by         text        not null default '',
  updated_at         timestamptz not null default now(),
  deleted            smallint    not null default 0 check (deleted in (0, 1))
);

create index if not exists expenses_group_idx on public.expenses (group_id, deleted);
create index if not exists expenses_date_idx  on public.expenses (group_id, date desc);

-- ---------------------------------------------------------------------------
-- expense_splits
-- ---------------------------------------------------------------------------

-- Invariant, enforced in the client repository: the live splits of an expense
-- sum to exactly expenses.amount_paise. It is not a database constraint
-- because splits arrive as individual operations and would transiently
-- violate it mid-sync; the client validates before writing and the sum is
-- re-derived on read.
create table if not exists public.expense_splits (
  id            uuid primary key,
  expense_id    uuid        not null references public.expenses (id) on delete cascade,
  group_id      uuid        not null references public.groups (id) on delete cascade,
  member_id     uuid        not null references public.group_members (id) on delete cascade,
  amount_paise  bigint      not null,
  hlc           text        not null,
  field_hlc     jsonb        not null default '{}'::jsonb,
  updated_by    text        not null default '',
  updated_at    timestamptz not null default now(),
  deleted       smallint    not null default 0 check (deleted in (0, 1))
);

create index if not exists expense_splits_expense_idx on public.expense_splits (expense_id, deleted);
create index if not exists expense_splits_group_idx   on public.expense_splits (group_id, deleted);
create index if not exists expense_splits_member_idx  on public.expense_splits (member_id);

-- ---------------------------------------------------------------------------
-- settlements
-- ---------------------------------------------------------------------------

-- A settlement is user-asserted, never verified: UPI gives apps no payment
-- callback, so this row means "someone pressed Mark as paid".
create table if not exists public.settlements (
  id              uuid primary key,
  group_id        uuid        not null references public.groups (id) on delete cascade,
  from_member_id  uuid        not null references public.group_members (id) on delete cascade,
  to_member_id    uuid        not null references public.group_members (id) on delete cascade,
  amount_paise    bigint      not null check (amount_paise > 0),
  method          text        not null default 'cash' check (method in ('upi', 'cash')),
  note            text,
  created_at      timestamptz not null default now(),
  created_by      uuid        not null,
  hlc             text        not null,
  field_hlc       jsonb        not null default '{}'::jsonb,
  updated_by      text        not null default '',
  updated_at      timestamptz not null default now(),
  deleted         smallint    not null default 0 check (deleted in (0, 1)),

  constraint settlements_distinct_parties check (from_member_id <> to_member_id)
);

create index if not exists settlements_group_idx on public.settlements (group_id, deleted);

-- ---------------------------------------------------------------------------
-- operations — the append-only sync log
-- ---------------------------------------------------------------------------

-- Every local write produces one operation describing only the fields it
-- changed. Clients pull operations newer than their cursor and merge them
-- field by field, so two people editing different fields of one expense while
-- offline both keep their edit.
create table if not exists public.operations (
  op_id          uuid primary key,
  table_name     text        not null
    check (table_name in
      ('users', 'groups', 'group_members', 'expenses', 'expense_splits', 'settlements')),
  row_id         uuid        not null,
  changed_fields jsonb       not null,
  hlc            text        not null,
  device_id      text        not null,
  user_id        uuid        not null,
  -- Deliberately NOT a foreign key to public.groups. The log is upstream of
  -- the materialised tables: the very first operation a device pushes for a
  -- new group is the one that creates that group's row. A reference here
  -- would be checked by an RI constraint trigger that Postgres fires *before*
  -- operations_materialise (see 20261213090200), so the insert would fail and
  -- an offline-created group could never be synced at all. group_id is a
  -- routing key -- it is what the pull query and the RLS policies filter on --
  -- not a reference. Rows orphaned by a deleted group are harmless: nobody can
  -- read them, because no one is a member of a group that does not exist.
  group_id       uuid,
  created_at     timestamptz not null default now(),
  -- Assigned by the database, not the client: the pull cursor must advance in
  -- the order the server accepted operations, which no client clock can know.
  seq            bigserial   not null
);

-- The pull query is "operations for my groups with seq > cursor", so the
-- cursor column leads the index.
create unique index if not exists operations_seq_key on public.operations (seq);
create index if not exists operations_group_seq_idx on public.operations (group_id, seq);
create index if not exists operations_row_idx       on public.operations (table_name, row_id);

-- An operation is immutable once written. The log is the audit trail and the
-- basis of every client's state; allowing edits would let one device rewrite
-- another's history.
create or replace function public.operations_are_immutable()
returns trigger
language plpgsql
as $$
begin
  raise exception 'operations is append-only: % is not allowed', tg_op;
end;
$$;

drop trigger if exists operations_no_update on public.operations;
create trigger operations_no_update
  before update or delete on public.operations
  for each row execute function public.operations_are_immutable();
