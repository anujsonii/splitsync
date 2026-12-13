-- ---------------------------------------------------------------------------
-- Lock down EXECUTE on the public functions
-- ---------------------------------------------------------------------------
--
-- The earlier migrations write `revoke all on function ... from public` and
-- then grant to `authenticated`, intending that only signed-in users can call
-- these functions. On Supabase that is not enough: the platform's default
-- privileges grant EXECUTE on every new function in `public` to `anon`,
-- `authenticated` and `service_role` *directly*, and revoking from the
-- `public` pseudo-role does not touch a direct grant. Every function below was
-- therefore callable over /rest/v1/rpc/ without signing in.
--
-- Who actually needs what:
--
--   * current_app_user_id, my_group_ids -- called by the RLS policies, which
--     run as the querying role. Every policy is `to authenticated`, so only
--     `authenticated` needs them.
--   * may_write_user_row -- called by `operations_insert` and by
--     apply_operation(); both run for signed-in callers only.
--   * group_for_invite -- the invite preview. Signed-in only, as the
--     materialise migration intended.
--   * apply_operation, operations_are_immutable -- trigger functions. A
--     trigger runs its function without checking the caller's EXECUTE
--     privilege, so no client role needs it, and nothing should call them
--     over RPC.

revoke execute on function public.current_app_user_id()   from public, anon;
revoke execute on function public.my_group_ids()          from public, anon;
revoke execute on function public.group_for_invite(text)  from public, anon;
revoke execute on function public.may_write_user_row(uuid) from public, anon;

revoke execute on function public.apply_operation()          from public, anon, authenticated;
revoke execute on function public.operations_are_immutable() from public, anon, authenticated;

-- The policies depend on these grants; restate them so this migration is
-- correct on its own.
grant execute on function public.current_app_user_id()  to authenticated;
grant execute on function public.my_group_ids()         to authenticated;
grant execute on function public.group_for_invite(text) to authenticated;
grant execute on function public.may_write_user_row(uuid) to authenticated;

-- operations_are_immutable was the one function without a fixed search_path.
-- Its body references no objects, so an empty path is safe and removes the
-- chance of it resolving anything a caller planted.
alter function public.operations_are_immutable() set search_path = '';

-- Stop the same gap reopening for functions added later: new functions in
-- `public` no longer become callable by anonymous visitors by default. Grant
-- `anon` explicitly in the migration that adds a function, if one ever needs
-- it.
alter default privileges for role postgres in schema public
  revoke execute on functions from public, anon;
