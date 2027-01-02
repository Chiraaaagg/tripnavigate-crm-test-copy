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
--     the time is set back to null. A parked Deal that also has an open row (an event that waits for its next
--     try) is not picked, but keeps the time set until that row is settled: if the row fails for good, the
--     Deal is picked then. The tries of a row are limited (8, about 2 hours), so the pass ends.
--   * Only the newest inbox row of a Deal is used, and only when no row of that Deal is open. A newer row
--     that failed for good (dead_letter) for a reason of its own does not count as the newest: it says
--     nothing about the owner, and it is never tried again here. The parked row behind it is.
--   * A re-queued row keeps its owner reason and gets origin 'reconcile' (staff "Try again" clears the
--     reason and writes 'manual_retry'). The claim takes such rows last, so new rows never wait behind them.
--     A Bitrix event that joins a waiting re-queued row makes it an 'event' row, which leaves that last
--     group. Only the daily check, when it joins such a row, leaves it there, behind at most 49 others.
--     The Deal apply overwrites the reason, as always.
--   * attempts starts again at 0 of the unchanged max_attempts. A re-queued row that fails for good is not
--     tried again in the same pass; the next pass, or staff with "Try again", tries it again.
--   * Linking a pair that is already linked asks for nothing.
--
-- Load: with N parked Deals one pass takes N / 50 scheduled runs. 1,191 parked Deals: 24 runs, 2 hours at
-- one run every 5 minutes. Bitrix reads: one list call per 25 Deals (48 for the pass, 2 per run), one
-- single read for a Deal the list does not return, and at most 2 (contact, company) for each Deal that
-- comes in. So at most 102 reads per scheduled run. Another link during a pass moves the time forward: the
-- Deals not tried yet stay first, those already tried in this pass are read once more, still 50 at a time,
-- and all is done at most N / 50 runs after the last link.
-- Audit history: every Deal that parks again writes one permanent integration.deal_needs_review row, as
-- every park does. So one pass adds about one row per Deal that stays parked (up to 1,191), and a second
-- link later adds as many again.
--
-- The nightly inbox clean-up (20270101000300) deletes only processed and ignored rows, so it never removes
-- a parked or a re-queued row. A row that brought a Deal in is kept because the Deal points at it.
--
-- To see how many parked Deals one link will have read again (not how many will come in: the owner is only
-- known in Bitrix), read only:
--   select count(*) from authz.parked_owner_deals('<portal member id>');
-- To ask for a pass on purpose (database owner only; nobody is linked, no audit row for the asking):
--   select authz.request_parked_deals_recheck();
-- To stop a running pass: update public.integration_sync_schedule set parked_recheck_at = null where id;
--
-- Replaces (same signatures, grants and owner kept by create or replace; changed lines marked "P0 relink"):
--   public.integration_claim_inbox(integer, integer)          from 20261107000100 (its last definition there)
--   authz.run_scheduled_bitrix_sync()                         from 20261107000100 (its last definition there)
--   public.integration_link_bitrix_user(uuid, bigint)         from 20261107000100
--   public.integration_record_bitrix_event(text, text, bigint, bigint)   from 20261007000100
-- On apply nothing is re-queued: parked_recheck_at starts null. Nothing is written to Bitrix.
-- Rollback (forward-only): restore the four bodies and drop the trigger memberships_recheck_parked_deals.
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

-- The Deals whose newest settled inbox row waits for an owner, with the time that row was last tried.
--   * dead_letter with an owner reason: a row this feature re-queued and that then failed for good.
--   * dead_letter without one is left out before the newest row is chosen, so it cannot hide a parked row.
--   * waiting: the Deal also has an open row, older or newer. That row reads the Deal, so the parked row is
--     not re-queued beside it; but if the open row fails for good, the parked row is needed after all.
-- One scan and one sort over the Deal rows on purpose. With a lookup per row ("not exists ...") the speed
-- depended on the planner statistics of the table: 27,000 rows took seconds while there were none.
create function authz.parked_owner_deals(p_portal text, p_tried_before timestamptz default 'infinity')
returns table (inbox_id uuid, source_deal_id bigint, tried_at timestamptz, waiting boolean)
language sql stable security definer set search_path = '' as $$
  select x.id, x.source_deal_id, x.tried_at, x.has_open
  from (
    select i.id, i.source_deal_id, i.status, i.reason_code,
      coalesce(greatest(i.processed_at, i.last_error_at), i.updated_at) as tried_at,
      row_number() over (partition by i.source_deal_id
        order by i.status in ('pending', 'processing', 'failed'), i.received_at desc, i.id desc) as newest,
      bool_or(i.status in ('pending', 'processing', 'failed')) over (partition by i.source_deal_id) as has_open
    from public.integration_inbox i
    where i.portal_member_id = p_portal and i.source_object = 'deal'
      and (i.status <> 'dead_letter'
           or (i.reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch')) is true)
  ) x
  where x.newest = 1
    and x.status in ('needs_review', 'dead_letter')
    and x.reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch')
    and x.tried_at < p_tried_before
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
      where i.status in ('needs_review', 'dead_letter') and not p.waiting
      order by p.tried_at, p.source_deal_id
      limit c_open_limit - v_open
      for update of i skip locked
    )
    update public.integration_inbox i
    set status = 'pending', attempts = 0, next_attempt_at = now(), origin = 'reconcile', updated_at = now()
    from picked
    where i.id = picked.id;
    get diagnostics v_n = row_count;
  end if;

  -- Finished: no parked Deal is left to hand over, and none waits for an open row of its own (see "waiting"
  -- above). Open rows of other Deals do not matter, so a row that waits for its next try cannot keep an
  -- unrelated request alive.
  if not exists (select 1 from authz.parked_owner_deals(v_portal, v_asked)) then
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
-- 4. The link, the scheduled run, the claim and the Bitrix event
-- ===========================================================================

create or replace function public.integration_link_bitrix_user(p_staff_user_id uuid, p_bitrix_user_id bigint)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_cfg public.integration_intake_config%rowtype;
  v_status text;
  v_other uuid;
  v_count integer;
  v_usable boolean := false;  -- P0 relink
  v_parked integer;  -- P0 relink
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

  -- P0 relink: only a new link starts a pass (v_other is set when this pair was already linked), and only
  -- for an owner the Deal apply accepts today. For anyone else (still invited, no Sales role in the branch)
  -- the pass starts when the Sales membership becomes active (section 5).
  if v_other is null then
    v_usable := authz.intake_owner_issue(v_cfg, p_bitrix_user_id) is null;
  end if;
  if v_usable then
    select count(*)::integer into v_parked from authz.parked_owner_deals(v_cfg.portal_member_id);
  end if;

  perform authz.write_audit('integration.bitrix_user_linked', v_cfg.pilot_legal_entity_id, null,
    'staff_profile', p_staff_user_id, null, jsonb_build_object('bitrixUserId', p_bitrix_user_id)
      || case when v_usable then jsonb_build_object('parkedDealsToCheck', v_parked) else '{}'::jsonb end);  -- P0 relink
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
    order by (i.origin = 'reconcile' and i.reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch')) is true,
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

create or replace function public.integration_record_bitrix_event(
  p_member_id text, p_event_type text, p_deal_id bigint, p_source_ts bigint
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_object text;
  v_config uuid;
  v_key text;
  v_id uuid;
begin
  perform authz.require_intake_portal(p_member_id);
  if p_event_type in ('ONCRMDEALADD', 'ONCRMDEALUPDATE') then
    v_object := 'deal';
  elsif p_event_type in ('ONCRMLEADADD', 'ONCRMLEADUPDATE') then
    v_object := 'lead';
  else
    raise exception 'unsupported event type' using errcode = '22023';
  end if;
  if p_deal_id is null or p_deal_id <= 0 then
    raise exception 'invalid % id', v_object using errcode = '22023';
  end if;
  if p_source_ts is null or p_source_ts < 0 or p_source_ts > 32503680000 then
    raise exception 'invalid event timestamp' using errcode = '22023';
  end if;
  select c.id into v_config from public.integration_intake_config c
  where c.portal_member_id = p_member_id and c.enabled;

  v_key := authz.intake_dedupe_key_object(p_member_id, v_object, p_event_type, p_deal_id, p_source_ts);
  -- Exact redelivery.
  select i.id into v_id from public.integration_inbox i where i.dedupe_key = v_key;
  if v_id is not null then
    return jsonb_build_object('inboxId', v_id, 'duplicate', true);
  end if;

  if not authz.intake_manifest_allows(v_config, v_object, p_deal_id) then
    insert into public.integration_inbox
      (portal_member_id, source_object, event_type, source_deal_id, source_ts, dedupe_key, origin,
       status, reason_code, attempts, next_attempt_at, processed_at)
    values (p_member_id, v_object, p_event_type, p_deal_id, p_source_ts, v_key, 'event',
       'ignored', 'not_in_manifest', 0, null, now())
    on conflict (dedupe_key) do nothing
    returning id into v_id;
    if v_id is not null then
      return jsonb_build_object('inboxId', v_id, 'duplicate', false);
    end if;
    select i.id into v_id from public.integration_inbox i where i.dedupe_key = v_key;
    return jsonb_build_object('inboxId', v_id, 'duplicate', true);
  end if;

  -- Coalesce into an unclaimed pending row for the same record (L6).
  select i.id into v_id from public.integration_inbox i
  where i.portal_member_id = p_member_id and i.source_object = v_object
    and i.source_deal_id = p_deal_id and i.status = 'pending'
  order by i.received_at
  limit 1;
  if v_id is not null then
    -- P0 relink: an event that joins a re-queued parked Deal takes it out of the group that is claimed last.
    update public.integration_inbox i set origin = 'event', updated_at = now()
    where i.id = v_id and i.status = 'pending' and i.origin = 'reconcile'
      and i.reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch');
    return jsonb_build_object('inboxId', v_id, 'duplicate', true);
  end if;

  insert into public.integration_inbox
    (portal_member_id, source_object, event_type, source_deal_id, source_ts, dedupe_key, origin)
  values (p_member_id, v_object, p_event_type, p_deal_id, p_source_ts, v_key, 'event')
  on conflict (dedupe_key) do nothing
  returning id into v_id;
  if v_id is not null then
    return jsonb_build_object('inboxId', v_id, 'duplicate', false);
  end if;
  select i.id into v_id from public.integration_inbox i where i.dedupe_key = v_key;
  return jsonb_build_object('inboxId', v_id, 'duplicate', true);
end;
$$;

-- ===========================================================================
-- 5. A linked person gets the Sales role in the branch (or finishes signing up)
-- ===========================================================================

create function authz.on_sales_membership_active() returns trigger
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_portal text;
  v_bitrix bigint;
begin
  -- A save that changes none of the three is not a new role.
  if tg_op = 'UPDATE' and (old.status, old.role_code, old.branch_id) is not distinct from (new.status, new.role_code, new.branch_id) then
    return null;
  end if;
  select c.portal_member_id, m.bitrix_user_id into v_portal, v_bitrix
  from public.bitrix_user_mappings m
  join public.integration_intake_config c on c.portal_member_id = m.portal_member_id
  where m.staff_user_id = new.user_id and m.active
    and c.pilot_legal_entity_id = new.legal_entity_id and c.pilot_branch_id = new.branch_id;
  if v_portal is not null then
    perform authz.write_audit('integration.parked_deals_recheck_asked', new.legal_entity_id, new.branch_id,
      'staff_profile', new.user_id, null,
      jsonb_build_object('bitrixUserId', v_bitrix, 'cause', 'sales_role_active',
        -- About: also counts parked Deals an open row already reads; misses those in the queue right now.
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
