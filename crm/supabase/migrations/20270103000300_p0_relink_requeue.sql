-- TripNavigate CRM - phase 0, track 3: parked Deals come in after a Bitrix owner is linked (audit S-01).
--
-- Why: a Deal whose Bitrix owner is not a linked Sales person is parked (inbox row needs_review, reason
-- unmapped_owner or owner_not_in_pilot_branch). The daily check queues a Deal once per Bitrix version, so
-- a parked Deal that nobody edits in Bitrix is never read again, also not after its owner is linked.
--
-- A parked row does not say who owns the Deal. So after a link every parked Deal is read once more, a few
-- per scheduled sync run; Deals of owners who are still not linked park again.
--
-- How it works:
--   * A link (or an active Sales membership in the branch for a linked person) writes one time,
--     integration_sync_schedule.parked_recheck_at: "every parked Deal last tried before this must be tried
--     again". Null = nothing to do.
--   * Each scheduled sync run first puts parked Deals back in the queue, LEAST RECENTLY TRIED FIRST, until
--     at most 50 rows are open in the queue. A Deal that parks again is now tried after the asked time, so
--     it is not picked again in this pass. That is why every parked Deal gets its turn. When none is left,
--     the time is set back to null.
--   * Only the newest inbox row of a Deal is used, and only when no row of that Deal is open.
--   * The row keeps its owner reason while it waits. The claim takes such rows last, so a new Bitrix event
--     or a changed Deal never waits behind them. The Deal apply overwrites the reason, as always.
--   * attempts starts again at 0 of the unchanged max_attempts. A row that fails for good (dead_letter) is
--     not tried again in the same pass; the next link, or staff with "Try again", tries it again.
--
-- Load: with N parked Deals one pass takes N / 50 scheduled runs. 1,191 parked Deals: 24 runs, 2 hours at
-- one run every 5 minutes. Bitrix reads: one list call per 25 Deals (48 for the pass, 2 per run), one
-- single read for a Deal the list does not return, and at most 2 (contact, company) for each Deal that
-- comes in. So at most 102 reads per scheduled run. Another link during a pass moves the time forward: the
-- Deals not tried yet stay first, those already tried in this pass are read once more, still 50 at a time,
-- and all is done at most N / 50 runs after the last link.
--
-- The nightly inbox clean-up (20270101000300) deletes only processed and ignored rows, so it never removes
-- a parked or a re-queued row. A row that brought a Deal in is kept because the Deal points at it.
--
-- To see how many parked Deals one link will have read again (not how many will come in: the owner is only
-- known in Bitrix), read only:
--   select count(*) from authz.parked_owner_deals('<portal member id>');
-- To stop a running pass: update public.integration_sync_schedule set parked_recheck_at = null where id;
--
-- Replaces (same signatures, grants and owner kept by create or replace; changed lines marked "P0 relink"):
--   public.integration_claim_inbox(integer, integer)          from 20261107000100 (its last definition there)
--   authz.run_scheduled_bitrix_sync()                         from 20261107000100 (its last definition there)
--   public.integration_link_bitrix_user(uuid, bigint)         from 20261107000100
-- On apply nothing is re-queued: parked_recheck_at starts null. Nothing is written to Bitrix.
-- Rollback (forward-only): restore the three bodies and drop the trigger memberships_recheck_parked_deals.
-- Deals that came in stay; they are real Bitrix Deals.
-- Generated types: integration_sync_schedule gains one nullable column (the lead regenerates them).

begin;
set local lock_timeout = '5s';

-- ===========================================================================
-- 1. The request (one time in the single schedule row)
-- ===========================================================================

alter table public.integration_sync_schedule add column parked_recheck_at timestamptz;

comment on column public.integration_sync_schedule.parked_recheck_at is
  'Parked Deals (owner not linked) last tried before this time are read again by the scheduled sync; null = none asked.';

-- ===========================================================================
-- 2. Which Deals are parked
-- ===========================================================================

-- The newest inbox row of each Deal that waits for an owner, with the time it was last tried. dead_letter:
-- only a row this feature re-queued still has an owner reason there.
create function authz.parked_owner_deals(p_portal text, p_tried_before timestamptz default 'infinity')
returns table (inbox_id uuid, source_deal_id bigint, tried_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select i.id, i.source_deal_id, t.tried_at
  from public.integration_inbox i
  cross join lateral (select coalesce(greatest(i.processed_at, i.last_error_at), i.updated_at) as tried_at) t
  where i.portal_member_id = p_portal and i.source_object = 'deal'
    and i.status in ('needs_review', 'dead_letter')
    and i.reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch')
    and t.tried_at < p_tried_before
    and not exists (
      select 1 from public.integration_inbox n
      where n.portal_member_id = i.portal_member_id and n.source_object = 'deal'
        and n.source_deal_id = i.source_deal_id and n.id <> i.id
        and (n.status in ('pending', 'processing', 'failed')
             or (n.received_at, n.id) > (i.received_at, i.id)))
$$;

-- ===========================================================================
-- 3. Ask for a pass, and hand over the next Deals
-- ===========================================================================

-- One minute ahead on purpose: a Deal being checked while the link is still being saved does not see the
-- link and parks again. Its try is then still before the asked time, so the pass reads it once more.
create function authz.request_parked_deals_recheck() returns void
language sql volatile security definer set search_path = '' as $$
  update public.integration_sync_schedule s set parked_recheck_at = now() + interval '1 minute' where s.id
$$;

-- Called by the scheduled sync run, before it calls the worker. Returns how many Deals were re-queued.
create function authz.requeue_parked_owner_deals() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  c_open_limit constant integer := 50;
  v_asked timestamptz;
  v_portal text;
  v_open integer;
  v_n integer := 0;
begin
  select s.parked_recheck_at into v_asked from public.integration_sync_schedule s where s.id;
  if v_asked is null or v_asked > now() then
    return 0;
  end if;
  select c.portal_member_id into v_portal from public.integration_intake_config c where c.enabled;
  if v_portal is null then
    return 0;
  end if;

  -- Everything still open counts (events, retries, the last round): never add to a queue that is behind.
  select count(*)::integer into v_open from (
    select 1 from public.integration_inbox i
    where i.portal_member_id = v_portal and i.status in ('pending', 'processing', 'failed')
    limit c_open_limit) x;

  if v_open < c_open_limit then
    with picked as materialized (
      select i.id
      from public.integration_inbox i
      join authz.parked_owner_deals(v_portal, v_asked) p on p.inbox_id = i.id
      where i.status in ('needs_review', 'dead_letter')
      order by p.tried_at, p.source_deal_id
      limit c_open_limit - v_open
      for update of i skip locked
    )
    update public.integration_inbox i
    set status = 'pending', attempts = 0, next_attempt_at = now(), origin = 'manual_retry', updated_at = now()
    from picked
    where i.id = picked.id;
    get diagnostics v_n = row_count;
  end if;

  -- Finished: nothing waits and nothing is left. Asked again instead of guessed (a row may be held).
  if v_open = 0 and v_n = 0 and not exists (select 1 from authz.parked_owner_deals(v_portal, v_asked)) then
    update public.integration_sync_schedule s set parked_recheck_at = null
    where s.id and s.parked_recheck_at = v_asked;
  end if;
  return v_n;
end;
$$;

revoke all on function
  authz.parked_owner_deals(text, timestamptz),
  authz.request_parked_deals_recheck(),
  authz.requeue_parked_owner_deals()
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. The link, the scheduled run and the claim
-- ===========================================================================

create or replace function public.integration_link_bitrix_user(p_staff_user_id uuid, p_bitrix_user_id bigint)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_cfg public.integration_intake_config%rowtype;
  v_status text;
  v_other uuid;
  v_count integer;
  v_usable boolean;      -- P0 relink
  v_parked integer := 0;  -- P0 relink
begin
  v_cfg := authz.require_manageable_intake();
  if not authz.can_admin_user('staff.manage', p_staff_user_id) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  if p_bitrix_user_id is null or p_bitrix_user_id <= 0 then
    raise exception 'invalid Bitrix user' using errcode = '22023';
  end if;
  select p.status into v_status from public.staff_profiles p where p.user_id = p_staff_user_id for update;
  if v_status is null or v_status = 'inactive' then
    raise exception 'staff member is not active or invited' using errcode = '22023';
  end if;

  select m.staff_user_id into v_other from public.bitrix_user_mappings m
  where m.portal_member_id = v_cfg.portal_member_id and m.bitrix_user_id = p_bitrix_user_id and m.active;
  if v_other is not null and v_other <> p_staff_user_id then
    raise exception 'this Bitrix user is already linked to another staff member' using errcode = '23505';
  end if;
  if exists (
    select 1 from public.bitrix_user_mappings m
    where m.portal_member_id = v_cfg.portal_member_id and m.staff_user_id = p_staff_user_id and m.active
      and m.bitrix_user_id <> p_bitrix_user_id
  ) then
    raise exception 'this staff member is already linked to another Bitrix user' using errcode = '23505';
  end if;

  insert into public.bitrix_user_mappings (portal_member_id, bitrix_user_id, staff_user_id, active, created_by, updated_by)
  values (v_cfg.portal_member_id, p_bitrix_user_id, p_staff_user_id, true, auth.uid(), auth.uid())
  on conflict (portal_member_id, bitrix_user_id) do update
    set staff_user_id = excluded.staff_user_id, active = true, updated_at = now(), updated_by = auth.uid();

  -- P0 relink: only an owner the Deal apply accepts today starts a pass. For anyone else (still invited,
  -- no Sales role in the branch) the pass starts when the Sales membership becomes active (section 5).
  v_usable := authz.intake_owner_issue(v_cfg, p_bitrix_user_id) is null;
  if v_usable then
    select count(*)::integer into v_parked from authz.parked_owner_deals(v_cfg.portal_member_id);
  end if;

  perform authz.write_audit('integration.bitrix_user_linked', v_cfg.pilot_legal_entity_id, null,
    'staff_profile', p_staff_user_id, null, jsonb_build_object('bitrixUserId', p_bitrix_user_id,
      'parkedDealsToCheck', v_parked));  -- P0 relink
  v_count := authz.reassign_bitrix_user_deals(v_cfg.portal_member_id, p_bitrix_user_id, 'linked');
  -- P0 relink: last, so the schedule row is locked as briefly as possible.
  if v_usable then
    perform authz.request_parked_deals_recheck();
  end if;
  return jsonb_build_object('dealsChanged', v_count);
end;
$$;

create or replace function authz.run_scheduled_bitrix_sync() returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_schedule public.integration_sync_schedule%rowtype;
  v_id bigint;
begin
  perform authz.settle_sync_dispatches();
  select * into v_schedule from public.integration_sync_schedule s where s.id for update skip locked;
  if v_schedule.id is null or not v_schedule.enabled then
    return;
  end if;
  if v_schedule.last_request_id is not null
     and v_schedule.last_dispatched_at > now() - interval '2 minutes'
     and not exists (select 1 from net._http_response r where r.id = v_schedule.last_request_id) then
    return;
  end if;
  -- P0 relink: hand the next few parked Deals to the run that is called below. Never stops the sync.
  begin
    perform authz.requeue_parked_owner_deals();
  exception when others then
    raise warning 'parked Deals were not handed back to the sync: %', sqlstate;
  end;
  v_id := authz.dispatch_bitrix_sync();
  if v_id is not null then
    update public.integration_sync_schedule s
    set last_request_id = v_id, last_dispatched_at = now()
    where s.id;
    insert into public.integration_sync_dispatches (request_id) values (v_id) on conflict do nothing;
  end if;
end;
$$;

CREATE OR REPLACE FUNCTION public.integration_claim_inbox(p_limit integer, p_lease_seconds integer)
 RETURNS SETOF jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if authz.deployment_environment() = 'unset' then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  if authz.deployment_environment() not in ('operational', 'test') then
    raise exception 'not_configured' using errcode = '55000';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'limit must be between 1 and 100' using errcode = '22023';
  end if;
  if p_lease_seconds is null or p_lease_seconds < 30 or p_lease_seconds > 900 then
    raise exception 'lease must be between 30 and 900 seconds' using errcode = '22023';
  end if;

  update public.integration_inbox i
  set status = 'dead_letter', lock_token = null, locked_until = null, next_attempt_at = null,
      last_error_code = coalesce(i.last_error_code, 'internal_error'), last_error_at = now(),
      updated_at = now()
  where i.status = 'processing' and i.locked_until <= now() and i.attempts >= i.max_attempts;

  return query
  with picked as (
    select i.id
    from public.integration_inbox i
    where (
        (i.status in ('pending', 'failed') and i.next_attempt_at <= now())
        or (i.status = 'processing' and i.locked_until <= now())
      )
      and i.attempts < i.max_attempts
      and exists (
        select 1 from public.integration_intake_config c
        where c.portal_member_id = i.portal_member_id and c.enabled
          and authz.intake_portal_allowed(c.portal_domain)
      )
    -- P0 relink: a re-queued parked Deal keeps its owner reason while it waits; everything else goes first.
    order by (i.reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch')) is true,
      coalesce(i.next_attempt_at, i.received_at), i.received_at, i.source_deal_id
    limit p_limit
    for update of i skip locked
  )
  update public.integration_inbox i
  set status = 'processing',
      lock_token = gen_random_uuid(),
      locked_until = now() + make_interval(secs => p_lease_seconds),
      attempts = i.attempts + 1,
      updated_at = now()
  from picked
  where i.id = picked.id
  returning jsonb_build_object(
    'inboxId', i.id,
    'lockToken', i.lock_token,
    'portalMemberId', i.portal_member_id,
    'sourceObject', i.source_object,
    'sourceId', i.source_deal_id::text,
    'sourceDealId', i.source_deal_id::text,
    'eventType', i.event_type,
    'origin', i.origin,
    'attempts', i.attempts);
end;
$function$;

-- ===========================================================================
-- 5. A linked person gets the Sales role in the branch (or finishes signing up)
-- ===========================================================================

create function authz.on_sales_membership_active() returns trigger
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_portal text;
  v_bitrix bigint;
begin
  select c.portal_member_id, m.bitrix_user_id into v_portal, v_bitrix
  from public.bitrix_user_mappings m
  join public.integration_intake_config c on c.portal_member_id = m.portal_member_id
  where m.staff_user_id = new.user_id and m.active
    and c.pilot_legal_entity_id = new.legal_entity_id and c.pilot_branch_id = new.branch_id;
  if v_portal is not null then
    perform authz.write_audit('integration.parked_deals_recheck_asked', new.legal_entity_id, new.branch_id,
      'staff_profile', new.user_id, null,
      jsonb_build_object('bitrixUserId', v_bitrix, 'cause', 'sales_role_active',
        'parkedDealsToCheck', (select count(*)::integer from authz.parked_owner_deals(v_portal))));
    perform authz.request_parked_deals_recheck();
  end if;
  return null;
end;
$$;

revoke all on function authz.on_sales_membership_active() from public, anon, authenticated, service_role;

create trigger memberships_recheck_parked_deals
  after insert or update of status, role_code, branch_id on public.memberships
  for each row when (new.status = 'active' and new.role_code = 'sales')
  execute function authz.on_sales_membership_active();

commit;
