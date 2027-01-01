-- TripNavigate CRM - speed work, part B: the staff access check in one call.
--
-- Plan: implementation/speed-2027-01-01/technical-notes.md, row "B access check".
--
-- New: public.my_staff_access(). It returns in one answer what the app's access
-- check (src/modules/identity/server/session.ts) asked for in eight calls:
-- public.my_session_status() and seven table reads.
--
-- How it stays as strict as the eight calls:
--   * The session decision is the existing public.my_session_status(). It is
--     called here, not copied, so a later change to that rule applies here too.
--   * SECURITY INVOKER: the lists are read as the signed-in person, so the row
--     rules (RLS) and table grants apply exactly as they do to direct reads.
--   * It takes no argument. The person is auth.uid(), never caller input.
--   * For any state other than 'ok' no list is read and none is returned.
--   * It stores nothing. Every call decides again.
--
-- Nothing existing is changed: the previous app version does not call it.
--
-- Release order: apply this file BEFORE the app version that calls it. Without
-- the function that app version refuses every staff page (it fails closed, it
-- has no fallback). The reverse order is harmless.
--
-- Rollback: put the previous app version live and leave this function unused.
-- Do not drop it while an app version that calls it can still be live.
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

create function public.my_staff_access() returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_session jsonb := public.my_session_status();
begin
  if v_uid is null or (v_session ->> 'state') is distinct from 'ok' then
    return jsonb_build_object('userId', v_uid, 'session', v_session);
  end if;

  return jsonb_build_object(
    'userId', v_uid,
    'session', v_session,
    -- One row or null (user_id is the primary key).
    'profile', (
      select jsonb_build_object('display_name', p.display_name, 'work_email', p.work_email, 'status', p.status)
      from public.staff_profiles p
      where p.user_id = v_uid),
    -- Oldest first: the page frame shows the first one as the person's main role
    -- when none is at a head office, so the order must not vary between calls.
    'memberships', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'legal_entity_id', m.legal_entity_id, 'branch_id', m.branch_id, 'role_code', m.role_code)
        order by m.created_at, m.id), '[]'::jsonb)
      from public.memberships m
      where m.user_id = v_uid and m.status = 'active'),
    'branches', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', b.id, 'name', b.name, 'is_head_office', b.is_head_office)), '[]'::jsonb)
      from public.branches b),
    'legalEntities', (
      select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'legal_name', e.legal_name)), '[]'::jsonb)
      from public.legal_entities e),
    'roles', (
      select coalesce(jsonb_agg(jsonb_build_object('code', r.code, 'name', r.name)), '[]'::jsonb)
      from public.roles r),
    'rolePermissions', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'role_code', rp.role_code, 'permission_code', rp.permission_code, 'scope', rp.scope)), '[]'::jsonb)
      from public.role_permissions rp),
    -- Not revoked. The app applies starts_at and expires_at, as before.
    'accessGrants', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'permission_code', g.permission_code, 'legal_entity_id', g.legal_entity_id, 'branch_id', g.branch_id,
        'starts_at', g.starts_at, 'expires_at', g.expires_at)), '[]'::jsonb)
      from public.access_grants g
      where g.user_id = v_uid and g.revoked_at is null));
end;
$$;

comment on function public.my_staff_access() is
  'The staff access check in one call: public.my_session_status() plus, only when its state is ok, the caller''s own profile, memberships, grants and the branches, entities, roles and role permissions their row rules let them read. Security invoker on purpose.';

revoke all on function public.my_staff_access() from public, anon, authenticated, service_role;
grant execute on function public.my_staff_access() to authenticated;

commit;
