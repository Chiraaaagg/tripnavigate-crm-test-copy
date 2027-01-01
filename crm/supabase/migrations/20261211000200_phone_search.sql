-- TripNavigate CRM - phone search (redesign leftovers, item 2).
--
-- Contract: docs/implementation/redesign-leftovers-2026-11-28/phone-search-contract.md
-- (frozen 28 November 2026), sections 1 (owner decisions O1-O7), 3.1, 4, 5,
-- 10, 11 and the owner answers at its end. Plan: plan.md section 4 in the same
-- folder. Slice P1 (database); the only migration of this work.
--
-- What changes:
--   1. Switch workflow_settings.phone_search (boolean, not null, default
--      false). On: everyone may find a Deal or Lead by a customer's full
--      10-digit Indian mobile number. Off: search behaves exactly as before
--      (the server falls back to today's reference / number / title search).
--      Constant default, so no table rewrite.
--   2. public.phone_search_log: one row per accepted phone search (user, kind,
--      number of CRM hits, time). It never holds a phone number, any part of
--      one, or any value derived from one. Row level security with the
--      restrictive session policy only; no privilege for any API role (definer
--      functions only). Pruned after 90 days.
--   3. Indexes: booking_version_contacts (mobile) and
--      quotation_version_contacts (mobile), both where mobile is not null.
--      deal_message_prefs already has deal_message_prefs_whatsapp_idx.
--   4. Helpers (no API grant): authz.search_mobile(text) (the number rule of
--      contract 3.1; steps 2-4 are the expression of authz.prefill_mobile,
--      20261120000600_b12_prefill.sql line 76), authz.phone_search_enabled(),
--      authz.phone_search_lead_reader() (the caller could pass the crm_leads
--      read rule of 20261127000200_lead_read_policy_set_based.sql for some
--      Lead), authz.prune_phone_search_log(integer).
--   5. Reads for the app (authenticated only): public.phone_search_enabled()
--      and public.crm_search_phone(p_phone, p_kind, p_limit) (contract 4.3 and
--      4.4). Equality matches only, on booking contacts (any version), WhatsApp
--      numbers and quotation contacts (not discarded versions); hits are kept
--      only when the caller could already open the Deal (authz.can_read_deal)
--      or Lead (authz.can_read_lead), so a Purchase, Flight or Visa person finds
--      only Deals of their own list and no Lead. The reply carries ids and
--      references only: never the number, a masked number, a name or which
--      table matched. 30 accepted searches per person per rolling hour.
--   6. authz.prune_machine_logs(integer, integer): body copied exactly from
--      20261208000130_s4_machine_log_prune.sql (line 57) plus one call of
--      authz.prune_phone_search_log before the retention policy is read and the
--      reply key phoneSearches on the ok reply. The no_policy reply is
--      unchanged ({"status":"no_policy"}); the search log is pruned in that case
--      too. Lines changed are marked "Phone search".
--   7. public.customer_party_search (owner answer O5, NOT behind the switch):
--      body copied from 20261128000130_vn_customer_parties.sql line 463 with
--      only the digits rule changed: a full Indian mobile (stored as ten digits
--      or as +91 and ten digits) or a full international number typed with its
--      +, never any 4 or more digits inside the stored number. Name and GSTIN
--      matching, the Deal gate, limits, order and reply are unchanged. The
--      generated column customer_parties.phone_digits stays (unused here now).
--   8. Switch plumbing, copied from the Deals filters migration
--      20261211000100_deals_work_filters_switch.sql (merged before this one, so
--      deals_work_filters survives): the audit trigger workflow_settings_audit
--      (its column list, line 62) plus phone_search;
--      public.admin_set_workflow_setting (line 73), public.workflow_settings_get
--      (line 185, new key phoneSearch) and public.settings_switch_states (line
--      208, new key phone_search last in the Features list). Lines changed are
--      marked "Phone search"; nothing else changes.
--
-- Privacy (contract section 10): no function here writes audit_events, raises
-- a notice, builds dynamic SQL or puts the searched text into an error, a hint,
-- a detail or a row. Refusals carry fixed words only.
--
-- Refusal tokens (crm_search_phone): 42501 not_authorized; 22023 invalid_input
-- with hint kind | limit | phone. Switched off and limit reached are replies
-- ({"status":"switched_off"}, {"status":"rate_limited","retryAfterSeconds":n}).
--
-- Rollback (forward-only): switch phone_search off; or a NEW migration that
-- revokes execute on public.crm_search_phone and public.phone_search_enabled
-- (the server then treats phone search as not installed and uses today's
-- search). The register search rule comes back only through a new migration
-- that re-creates the 20261128000130 body. The column, the indexes and the log
-- table are harmless when unused.
--
-- Apply history: written 28 November 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Switch
-- ===========================================================================

alter table public.workflow_settings
  add column phone_search boolean not null default false;
comment on column public.workflow_settings.phone_search is
  'Phone search: everyone may find a Deal or Lead they can already open by a customer''s full 10-digit mobile number (30 searches an hour per person, counted, never the number; Leads also checked in Bitrix read-only). Off: search as before. Switching on needs the owner''s APPROVE.';

-- ===========================================================================
-- 2. Settings audit (column list of 20261211000100 plus the new column)
-- ===========================================================================

drop trigger workflow_settings_audit on public.workflow_settings;
create trigger workflow_settings_audit
  after insert or update or delete on public.workflow_settings
  for each row execute function authz.audit_settings_change(
    'settings.workflow_changed', 'intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
    'prefill_auto_fill', 'referral_drafts', 'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search');

-- ===========================================================================
-- 3. Search count log
-- ===========================================================================

create table public.phone_search_log (
  id bigint generated always as identity primary key,
  -- staff_profiles rows are never deleted today (offboarding sets status
  -- inactive; auth.users references them with on delete restrict); cascade as
  -- in 20261129000200_bf2_bitrix_refresh.sql line 63.
  user_id uuid not null references public.staff_profiles (user_id) on delete cascade,
  kind text not null check (kind in ('deal', 'lead', 'all')),
  crm_hits smallint not null check (crm_hits between 0 and 40),
  searched_at timestamptz not null default now()
);
create index phone_search_log_user_time_idx on public.phone_search_log (user_id, searched_at desc);
create index phone_search_log_time_idx on public.phone_search_log (searched_at);
comment on table public.phone_search_log is
  'Phone search count log: one row per accepted search (who, Deals / Leads / both, how many CRM records were returned, when). Never holds a phone number, any part of one, or any value derived from one. Enforces 30 searches per person per rolling hour; rows older than 90 days are pruned nightly. Written only by crm_search_phone; no API access.';
comment on column public.phone_search_log.crm_hits is
  'Deals plus Leads returned from the CRM''s own tables after the open rules (Bitrix answers are not counted).';

alter table public.phone_search_log enable row level security;
create policy require_valid_session on public.phone_search_log as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.phone_search_log from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. Indexes for the equality look-ups (deal_message_prefs_whatsapp_idx exists)
-- ===========================================================================

create index booking_version_contacts_mobile_any_idx on public.booking_version_contacts (mobile)
  where mobile is not null;
create index quotation_version_contacts_mobile_idx on public.quotation_version_contacts (mobile)
  where mobile is not null;

-- ===========================================================================
-- 5. Helpers (no API grant)
-- ===========================================================================

-- Contract 3.1: a phone-like text of 10 to 20 characters (digits, space,
-- + - ( ) .) whose digits, after dropping one leading 91 or 0 that is followed
-- by exactly ten digits, are a full Indian mobile. Null otherwise. Steps 2-4
-- are the expression of authz.prefill_mobile.
create function authz.search_mobile(p_text text) returns text
language sql immutable set search_path = '' as $$
  select case when m ~ '^[6-9][0-9]{9}$' then m end
  from (
    select case when char_length(t) between 10 and 20 and t ~ '^[0-9 +().-]+$'
                then regexp_replace(regexp_replace(t, '[^0-9]', '', 'g'), '^(91|0)(?=[0-9]{10}$)', '') end as m
    from (select btrim(p_text) as t) s
  ) x
$$;

create function authz.phone_search_enabled() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select s.phone_search from public.workflow_settings s where s.id), false)
$$;

-- True when the caller could pass the crm_leads read rule for some Lead
-- (20261127000200): no Purchase role anywhere, and an active Sales or Manager
-- branch, or integration.manage at company level. Only then may the server ask
-- Bitrix for Leads with the number.
create function authz.phone_search_lead_reader() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false)
    and not authz.my_purchase_anywhere()
    and (cardinality(authz.my_active_role_branches('sales')) > 0
         or cardinality(authz.my_active_role_branches('manager')) > 0
         or cardinality(authz.my_permission_entities('integration.manage', 'entity')) > 0)
$$;

-- Rows older than 90 days, oldest first, in rounds of at most p_batch rows
-- (clamped to 100..10,000), at most 10 rounds per call. Answers the number of
-- rows deleted. Only this table is named in the DELETE.
create function authz.prune_phone_search_log(p_batch integer default 5000) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_batch integer := least(greatest(coalesce(p_batch, 5000), 100), 10000);
  v_cutoff timestamptz := now() - interval '90 days';
  v_round integer := 0;
  v_n integer;
  v_total integer := 0;
begin
  loop
    delete from public.phone_search_log l
    where l.id in (
      select x.id from public.phone_search_log x
      where x.searched_at < v_cutoff
      order by x.searched_at
      limit v_batch);
    get diagnostics v_n = row_count;
    v_total := v_total + v_n;
    v_round := v_round + 1;
    exit when v_n < v_batch or v_round >= 10;
  end loop;
  return v_total;
end;
$$;

-- ===========================================================================
-- 6. Reads for the app
-- ===========================================================================

-- The switch, for the screens' hints only (the server never trusts it; every
-- phone search is checked again by crm_search_phone).
create function public.phone_search_enabled() returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return authz.phone_search_enabled();
end;
$$;

-- Contract 4.3 / 4.4. Steps in this order: session; kind and limit; the
-- number; the switch; the hourly limit (serialised per person); equality
-- matches; the open rules on the candidate ids only (index look-ups by
-- primary key, never per table row); list order; one count row; the reply.
create function public.crm_search_phone(p_phone text, p_kind text default 'all', p_limit integer default 20)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_m text;
  v_used integer;
  v_oldest timestamptz;
  v_deal_ids uuid[] := '{}';
  v_lead_ids uuid[] := '{}';
  v_deals jsonb := '[]'::jsonb;
  v_leads jsonb := '[]'::jsonb;
  v_deal_n integer := 0;
  v_lead_n integer := 0;
  v_per_hour constant integer := 30;
  v_window constant interval := interval '1 hour';
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('deal', 'lead', 'all') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 20 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'limit';
  end if;
  v_m := authz.search_mobile(p_phone);
  if v_m is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'phone';
  end if;
  if not authz.phone_search_enabled() then
    return jsonb_build_object('status', 'switched_off');
  end if;

  -- 30 accepted searches per person per rolling hour; one person's searches
  -- are counted one at a time.
  perform pg_advisory_xact_lock(hashtextextended('phone_search:' || v_uid::text, 0));
  select count(*)::integer, min(l.searched_at) into v_used, v_oldest
  from public.phone_search_log l
  where l.user_id = v_uid and l.searched_at > now() - v_window;
  if v_used >= v_per_hour then
    return jsonb_build_object('status', 'rate_limited', 'retryAfterSeconds',
      least(3600, greatest(1, ceil(extract(epoch from (v_oldest + v_window - now())))::integer)));
  end if;

  if p_kind <> 'lead' then
    select coalesce(array_agg(distinct x.id), '{}') into v_deal_ids
    from (
      select c.deal_id as id from public.booking_version_contacts c where c.mobile = v_m
      union all
      select p.deal_id from public.deal_message_prefs p where p.whatsapp_mobile = v_m
      union all
      select coalesce(q.deal_id, q.linked_deal_id)
      from public.quotation_version_contacts c
      join public.quotation_versions v on v.id = c.quotation_version_id
      join public.quotations q on q.id = v.quotation_id
      where c.mobile = v_m and v.status <> 'discarded'
    ) x
    where x.id is not null;

    select count(*)::integer,
           coalesce(jsonb_agg(jsonb_build_object('id', y.id, 'reference', y.reference) order by y.rn)
                      filter (where y.rn <= p_limit), '[]'::jsonb)
    into v_deal_n, v_deals
    from (
      select d.id, d.reference, row_number() over (order by d.source_deal_id desc nulls last, d.id) as rn
      from public.deals d
      where d.id = any (v_deal_ids) and d.removed_at is null and authz.can_read_deal(d.id)
    ) y;
  end if;

  if p_kind <> 'deal' then
    select coalesce(array_agg(distinct q.lead_id), '{}') into v_lead_ids
    from public.quotation_version_contacts c
    join public.quotation_versions v on v.id = c.quotation_version_id
    join public.quotations q on q.id = v.quotation_id
    where c.mobile = v_m and v.status <> 'discarded' and q.lead_id is not null;

    select count(*)::integer,
           coalesce(jsonb_agg(jsonb_build_object('id', y.id, 'reference', y.reference) order by y.rn)
                      filter (where y.rn <= p_limit), '[]'::jsonb)
    into v_lead_n, v_leads
    from (
      select l.id, l.reference, row_number() over (order by l.source_lead_id desc, l.id) as rn
      from public.crm_leads l
      where l.id = any (v_lead_ids) and authz.can_read_lead(l.id)
    ) y;
  end if;

  insert into public.phone_search_log (user_id, kind, crm_hits)
  values (v_uid, p_kind, least(v_deal_n, p_limit) + least(v_lead_n, p_limit));

  return jsonb_build_object(
    'status', 'ok',
    'deals', v_deals,
    'leads', v_leads,
    'dealsMore', v_deal_n > p_limit,
    'leadsMore', v_lead_n > p_limit,
    'leadLookup', p_kind <> 'deal' and coalesce(authz.phone_search_lead_reader(), false),
    'remaining', greatest(0, v_per_hour - v_used - 1));
end;
$$;

-- ===========================================================================
-- 7. Nightly prune (body of 20261208000130 line 57; lines marked "Phone search")
-- ===========================================================================

create or replace function authz.prune_machine_logs(p_batch integer default 5000, p_rounds integer default 10) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_batch integer := least(greatest(coalesce(p_batch, 5000), 100), 10000);
  v_rounds integer := least(greatest(coalesce(p_rounds, 10), 1), 10);
  v_days integer;
  v_cutoff timestamptz;
  v_round integer;
  v_n integer;
  v_runs integer := 0;
  v_dispatches integer := 0;
  v_cron integer := 0;
  v_more boolean := false;
  v_phone integer := 0;  -- Phone search (20261211000200)
begin
  perform set_config('lock_timeout', '5s', true);

  -- Phone search (20261211000200): the search count log keeps 90 days (its own rule, not the
  -- schedule's retention), so it is pruned before the policy is read, even without a schedule row.
  v_phone := authz.prune_phone_search_log(v_batch);

  select greatest(s.log_retention_days, 7) into v_days from public.integration_sync_schedule s where s.id;
  if v_days is null then
    return jsonb_build_object('status', 'no_policy');
  end if;
  v_cutoff := now() - make_interval(days => v_days);

  -- 1. Worker and reconcile heartbeats.
  v_round := 0;
  loop
    delete from public.integration_worker_runs w
    where w.id in (
      select x.id from public.integration_worker_runs x
      where x.finished_at < v_cutoff
      limit v_batch);
    get diagnostics v_n = row_count;
    v_runs := v_runs + v_n;
    v_round := v_round + 1;
    exit when v_n < v_batch;
    if v_round >= v_rounds then
      v_more := true;
      exit;
    end if;
  end loop;

  -- 2. Answered scheduler, event, copy and chain calls.
  v_round := 0;
  loop
    delete from public.integration_sync_dispatches d
    where d.request_id in (
      select x.request_id from public.integration_sync_dispatches x
      where x.dispatched_at < v_cutoff and x.answered_at is not null
      order by x.dispatched_at
      limit v_batch);
    get diagnostics v_n = row_count;
    v_dispatches := v_dispatches + v_n;
    v_round := v_round + 1;
    exit when v_n < v_batch;
    if v_round >= v_rounds then
      v_more := true;
      exit;
    end if;
  end loop;

  -- 3. pg_cron's own run history (only where pg_cron exists).
  if to_regclass('cron.job_run_details') is not null then
    v_round := 0;
    loop
      execute 'delete from cron.job_run_details d where d.runid in ('
        || 'select x.runid from cron.job_run_details x '
        || 'where coalesce(x.end_time, x.start_time) < $1 order by x.runid limit $2)'
        using v_cutoff, v_batch;
      get diagnostics v_n = row_count;
      v_cron := v_cron + v_n;
      v_round := v_round + 1;
      exit when v_n < v_batch;
      if v_round >= v_rounds then
        v_more := true;
        exit;
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'retentionDays', v_days,
    'cutoff', v_cutoff,
    'workerRuns', v_runs,
    'dispatches', v_dispatches,
    'cronRuns', v_cron,
    'more', v_more,
    'phoneSearches', v_phone);  -- Phone search
end;
$$;

-- ===========================================================================
-- 8. Register search, full number only (body of 20261128000130 line 463;
--    lines marked "Phone search")
-- ===========================================================================

-- 2+ characters over the name (prefix first, then contains), a full phone
-- number (Indian mobile stored as ten digits or +91 and ten digits, or a full
-- international number typed with its +) or the GSTIN prefix. With p_deal_id:
-- the caller must edit or accept that Deal's booking; parties of the Deal's
-- entity in its branch or entity-wide. Without: every party the caller may read.
create or replace function public.customer_party_search(p_query text, p_deal_id uuid default null, p_limit integer default 20,
  p_offset integer default 0) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_q text := lower(btrim(coalesce(p_query, '')));
  v_like text;
  v_mobile text;  -- Phone search (20261211000200)
  v_intl text;  -- Phone search
  v_gst text;
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 50);
  v_offset integer := least(greatest(coalesce(p_offset, 0), 0), 1000);
  v_rows jsonb;
  v_n integer;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_deal_id is not null then
    select * into v_deal from public.deals d where d.id = p_deal_id;
    if v_deal.id is null or v_deal.removed_at is not null
       or not (authz.can_edit_booking_draft(p_deal_id) or authz.can_confirm_booking(p_deal_id))
       or authz.holds_role('purchase', v_deal.legal_entity_id) then
      raise exception 'not_authorized' using errcode = '42501';
    end if;
  end if;
  if char_length(v_q) < 2 or char_length(v_q) > 100 then
    return jsonb_build_object('items', '[]'::jsonb, 'hasMore', false);
  end if;
  v_like := authz.vn_like_escape(v_q);
  -- Phone search (20261211000200, owner answer O5): a full number only, never a part of one.
  v_mobile := authz.search_mobile(v_q);
  v_intl := regexp_replace(v_q, '[ ()-]', '', 'g');
  v_intl := case when v_intl ~ '^\+[1-9][0-9]{6,14}$' then v_intl end;
  v_gst := case when upper(v_q) ~ '^[0-9]{2}[A-Z0-9]{0,13}$' then upper(v_q) end;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'partyType', x.party_type, 'name', x.name, 'city', x.city,
           'stateCode', x.state_code, 'gstin', x.gstin, 'checkStatus', x.check_status,
           'branchName', (select b.name from public.branches b where b.id = x.branch_id))
           order by x.prefix desc, x.name_key, x.id), '[]'::jsonb), count(*)::integer
  into v_rows, v_n
  from (
    select p.*, (p.name_key like v_like || '%') as prefix
    from public.customer_parties p
    where (case when v_deal.id is not null
                then p.legal_entity_id = v_deal.legal_entity_id and (p.branch_id is null or p.branch_id = v_deal.branch_id)
                else authz.vn_party_can_read(p) end)
      and (p.name_key like '%' || v_like || '%'
           or (v_mobile is not null and (p.phone = v_mobile or p.phone = '+91' || v_mobile))
           or (v_intl is not null and p.phone = v_intl)
           or (v_gst is not null and p.gstin like v_gst || '%'))
    order by (p.name_key like v_like || '%') desc, p.name_key, p.id
    limit v_limit + 1 offset v_offset
  ) x;
  return jsonb_build_object('items', case when v_n > v_limit then v_rows - v_limit else v_rows end,
    'hasMore', v_n > v_limit);
end;
$$;

-- ===========================================================================
-- 9. Switch command and reads (bodies of 20261211000100; lines marked "Phone search")
-- ===========================================================================

-- public.admin_set_workflow_setting (replaces 20261211000100_deals_work_filters_switch.sql:73). Phone search: key phone_search.
create or replace function public.admin_set_workflow_setting(p_key text, p_value boolean, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_before public.workflow_settings%rowtype;
  v_after public.workflow_settings%rowtype;
  v_reason text;
  v_prev text[];
  v_was boolean;
  v_now boolean;
  -- B1.1c
  v_created integer := 0;
  v_skipped integer := 0;
  v_item record;
  v_task uuid;
  v_timeout text;  -- Batch 2
begin
  if not authz.can_switch_live_settings(null) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_reason := authz.settings_change_reason(p_reason);
  if p_key is null or p_key not in ('intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
                                    'prefill_auto_fill', 'referral_drafts',  -- Batch 3
                                    'deals_work_filters',  -- Deals work filters (20261211000100)
                                    'phone_search')  -- Phone search (20261211000200)
     or p_value is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- Batch 2 (Echo L11, F.6 N5): wait at most 5 s for the settings row only;
  -- a held row (55P03 here and only here) is settings_busy.
  v_timeout := current_setting('lock_timeout');
  begin
    perform set_config('lock_timeout', '5s', true);
    select * into v_before from public.workflow_settings s where s.id for update;
    perform set_config('lock_timeout', v_timeout, true);
  exception when lock_not_available then
    raise exception 'settings_busy' using errcode = '55P03';
  end;
  if v_before.id is null then
    raise exception 'settings row missing' using errcode = '55000';
  end if;

  v_prev := authz.settings_begin_change('admin_set_workflow_setting', v_reason);
  update public.workflow_settings s
  set intake_prompt_enabled = case when p_key = 'intake_prompt_enabled' then p_value else s.intake_prompt_enabled end,
      service_items_enabled = case when p_key = 'service_items_enabled' then p_value else s.service_items_enabled end,
      visa_passport_tasks_enabled = case when p_key = 'visa_passport_tasks_enabled' then p_value
                                         else s.visa_passport_tasks_enabled end,
      prefill_auto_fill = case when p_key = 'prefill_auto_fill' then p_value else s.prefill_auto_fill end,
      referral_drafts = case when p_key = 'referral_drafts' then p_value else s.referral_drafts end,  -- Batch 3
      deals_work_filters = case when p_key = 'deals_work_filters' then p_value else s.deals_work_filters end,  -- Deals work filters
      phone_search = case when p_key = 'phone_search' then p_value else s.phone_search end  -- Phone search
  where s.id
  returning * into v_after;
  perform authz.settings_end_change(v_prev);

  v_was := case p_key when 'intake_prompt_enabled' then v_before.intake_prompt_enabled
                      when 'service_items_enabled' then v_before.service_items_enabled
                      when 'prefill_auto_fill' then v_before.prefill_auto_fill
                      when 'referral_drafts' then v_before.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_before.deals_work_filters  -- Deals work filters
                      when 'phone_search' then v_before.phone_search  -- Phone search
                      else v_before.visa_passport_tasks_enabled end;
  v_now := case p_key when 'intake_prompt_enabled' then v_after.intake_prompt_enabled
                      when 'service_items_enabled' then v_after.service_items_enabled
                      when 'prefill_auto_fill' then v_after.prefill_auto_fill
                      when 'referral_drafts' then v_after.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_after.deals_work_filters  -- Deals work filters
                      when 'phone_search' then v_after.phone_search  -- Phone search
                      else v_after.visa_passport_tasks_enabled end;
  -- B1.1c: switching the desk on creates each missing task once (accepted
  -- visa/passport items); removed and lost Deals are skipped and counted.
  -- Review V3: also when already on (repair: Deals active again, a confirm that
  -- raced the first switch-on). Idempotent by task key.
  if p_key = 'visa_passport_tasks_enabled' and v_now then
    for v_item in
      -- Batch 4: one predicate source with workflow_visa_task_preview().
      select x.id, x.deal_id, x.service_type, x.department, x.version_id, x.version_no, x.legal_entity_id,
        x.branch_id, x.skip
      from authz.visa_desk_launch_items() x
      order by x.deal_id, x.item_no
    loop
      if v_item.skip then
        v_skipped := v_skipped + 1;
        continue;
      end if;
      v_task := null;
      insert into public.fulfilment_tasks (deal_id, legal_entity_id, branch_id, booking_version_id, service_purpose, task_key,
        created_by, service_item_id, department)
      values (v_item.deal_id, v_item.legal_entity_id, v_item.branch_id, v_item.version_id, v_item.service_type,
        'item:' || v_item.id::text || ':' || v_item.service_type, (select auth.uid()), v_item.id, 'visa')
      on conflict (task_key) do nothing
      returning id into v_task;
      if v_task is null then
        continue;
      end if;
      v_created := v_created + 1;
      insert into public.outbox_events (legal_entity_id, aggregate_type, aggregate_id, event_type, payload)
      values (v_item.legal_entity_id, 'fulfilment_task', v_task, 'fulfilment.task_created',
        jsonb_build_object('task_id', v_task, 'version_id', v_item.version_id, 'deal_id', v_item.deal_id,
          'version_no', v_item.version_no, 'service_purpose', v_item.service_type,
          'service_item_id', v_item.id, 'service_type', v_item.service_type))
      on conflict (event_type, aggregate_id) do nothing;
      perform authz.write_audit('fulfilment.task_created', v_item.legal_entity_id, v_item.branch_id,
        'fulfilment_task', v_task, null,
        jsonb_build_object('dealId', v_item.deal_id, 'versionId', v_item.version_id, 'versionNo', v_item.version_no,
          'serviceItemId', v_item.id, 'serviceType', v_item.service_type, 'cause', 'desk_launch'));
    end loop;
  end if;
  return jsonb_build_object('key', p_key, 'changed', v_was is distinct from v_now, 'before', v_was, 'after', v_now,
    'updatedAt', v_after.updated_at)
    || case when p_key = 'visa_passport_tasks_enabled' then jsonb_build_object('tasksCreated', v_created, 'skipped', v_skipped)
            else '{}'::jsonb end;
end;
$$;

-- public.workflow_settings_get (replaces 20261211000100_deals_work_filters_switch.sql:185). Phone search: phoneSearch.
create or replace function public.workflow_settings_get() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return (select jsonb_build_object('intakePromptEnabled', s.intake_prompt_enabled,
    'serviceItemsEnabled', s.service_items_enabled,
    -- B1.1
    'visaPassportTasksEnabled', s.visa_passport_tasks_enabled,
    -- Batch 2
    'prefillAutoFill', s.prefill_auto_fill,
    -- Batch 3
    'referralDrafts', s.referral_drafts,
    -- Deals work filters (20261211000100)
    'dealsWorkFilters', s.deals_work_filters,
    -- Phone search (20261211000200)
    'phoneSearch', s.phone_search,
    'updatedAt', s.updated_at)
    from public.workflow_settings s where s.id);
end;
$$;

-- public.settings_switch_states (replaces 20261211000100_deals_work_filters_switch.sql:208). Phone search: the new key last in the Features list.
create or replace function public.settings_switch_states() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_super boolean;
  v_wf public.workflow_settings%rowtype;
  v_workflow jsonb;
  v_n integer;
  v_cfg public.integration_intake_config%rowtype;
  v_bitrix jsonb;
  v_sync boolean;
  v_saved public.audit_events%rowtype;
  v_live jsonb;
  v_booking boolean;
  v_procurement boolean;
  k text;
  v_items jsonb;
  v_purchase boolean;  -- Echo-A M1
  v_integration boolean;  -- Echo-A L9
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_super := authz.can_switch_live_settings(null);
  v_purchase := authz.holds_purchase_anywhere();
  v_integration := not v_purchase and coalesce(authz.can_admin_any('integration.manage'), false);

  -- Workflow switches: Super Admin at aal2 (may change), and integration
  -- managers who hold no Purchase role (read only, as workflow_settings_get
  -- showed them before; Echo-A L9).
  if v_super or v_integration then
    select * into v_wf from public.workflow_settings s where s.id;
    v_items := '[]'::jsonb;
    foreach k in array array['service_items_enabled', 'intake_prompt_enabled', 'visa_passport_tasks_enabled',
                             'prefill_auto_fill', 'referral_drafts',
                             'deals_work_filters' /* Deals work filters */,
                             'phone_search' /* Phone search */] loop
      v_items := v_items || jsonb_build_object(
        'key', k,
        'state', authz.switch_state(case when v_wf.id is null then null else (to_jsonb(v_wf) ->> k)::boolean end),
        'lastChange', authz.settings_last_change('settings.workflow_changed', null, null, array[k], 'bool'));
    end loop;
    v_workflow := jsonb_build_object('readable', v_wf.id is not null, 'canSwitch', v_super, 'switches', v_items);
  end if;

  -- Bitrix connection (integration.manage or Super Admin of the config's
  -- company); never a Purchase holder (Echo-A M1, money-privacy-settings 6.4).
  select count(*) into v_n from public.integration_intake_config;
  if v_n = 1 and not v_purchase then
    select * into v_cfg from public.integration_intake_config;
    if coalesce(authz.can_admin('integration.manage', v_cfg.pilot_legal_entity_id), false)
       or authz.can_switch_live_settings(v_cfg.pilot_legal_entity_id) then
      v_items := '[]'::jsonb;
      foreach k in array array['bitrix_trip_facts_read', 'lead_intake_unowned', 'bitrix_id_proof_copy',
                               'bitrix_name_read'] loop
        v_items := v_items || jsonb_build_object(
          'key', k,
          'state', authz.switch_state((to_jsonb(v_cfg) ->> k)::boolean),
          'lastChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null, array[k], 'bool'));
      end loop;
      v_items := v_items || jsonb_build_object(
        'key', 'won_only_intake',
        'state', authz.switch_state(v_cfg.deal_entry_stage_ids is not null),
        'lastChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null,
                                                 array['deal_entry_stage_ids'], 'not_null'));
      -- VN: the trip details switch, after the existing list (order kept).
      v_items := v_items || jsonb_build_object(
        'key', 'bitrix_trip_details_read',
        'state', authz.switch_state(v_cfg.bitrix_trip_details_read),
        'lastChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null,
                                                 array['bitrix_trip_details_read'], 'bool'));
      select s.enabled into v_sync from public.integration_sync_schedule s where s.id;
      select a.* into v_saved from public.audit_events a
      where a.action = 'integration.settings_updated' and a.target_id = v_cfg.id
      order by a.occurred_at desc, a.id desc limit 1;
      v_bitrix := jsonb_build_object(
        'readable', true,
        'canSwitch', authz.can_switch_live_settings(v_cfg.pilot_legal_entity_id),
        'canManageSync', coalesce(authz.can_admin('integration.manage', v_cfg.pilot_legal_entity_id), false),
        'connectionEnabled', v_cfg.enabled,
        'pilotLegalEntityId', v_cfg.pilot_legal_entity_id,
        'pilotBranchId', v_cfg.pilot_branch_id,
        'pilotBranchName', (select b.name from public.branches b where b.id = v_cfg.pilot_branch_id),
        'switches', v_items,
        'syncSettings', jsonb_build_object(
          'categoryIds', to_jsonb(authz.intake_categories(v_cfg)),
          'stageIds', to_jsonb(v_cfg.eligible_stage_ids),
          'cutoffAt', v_cfg.cutoff_at,
          'leadIntakeMode', v_cfg.lead_intake_mode,
          'dealIntakeMode', v_cfg.deal_intake_mode,
          'autoSync', authz.switch_state(v_sync),
          'lastScopeChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null,
            array['eligible_category_ids', 'category_id', 'eligible_stage_ids', 'cutoff_at', 'lead_intake_mode',
                  'deal_intake_mode'], null),
          'lastSaved', case when v_saved.id is null then null else jsonb_build_object(
            'at', v_saved.occurred_at,
            'byName', (select p.display_name from public.staff_profiles p where p.user_id = v_saved.actor_user_id),
            'byYou', v_saved.actor_user_id is not null and v_saved.actor_user_id = (select auth.uid()),
            'reason', v_saved.reason,
            'autoSync', case when jsonb_typeof(v_saved.details -> 'syncEnabled') = 'boolean'
                             then v_saved.details -> 'syncEnabled' else 'null'::jsonb end,
            'hidden', case when jsonb_typeof(v_saved.details -> 'removed') = 'number'
                           then v_saved.details -> 'removed' else 'null'::jsonb end,
            'broughtBack', case when jsonb_typeof(v_saved.details -> 'restored') = 'number'
                                then v_saved.details -> 'restored' else 'null'::jsonb end) end));
    end if;
  elsif v_n <> 1 and not v_purchase and (v_integration or v_super) then
    -- No or several configurations: everything Unknown, never Off.
    v_bitrix := jsonb_build_object(
      'readable', false, 'canSwitch', false, 'canManageSync', false, 'connectionEnabled', null,
      'pilotLegalEntityId', null, 'pilotBranchId', null, 'pilotBranchName', null,
      'switches', (select jsonb_agg(jsonb_build_object('key', x, 'state', 'unknown', 'lastChange', null) order by o)
                   from unnest(array['bitrix_trip_facts_read', 'lead_intake_unowned', 'bitrix_id_proof_copy',
                                     'bitrix_name_read', 'won_only_intake',
                                     'bitrix_trip_details_read' /* VN */]) with ordinality u (x, o)),
      'syncSettings', jsonb_build_object('categoryIds', null, 'stageIds', null, 'cutoffAt', null,
        'leadIntakeMode', null, 'dealIntakeMode', null, 'autoSync', 'unknown', 'lastScopeChange', null,
        'lastSaved', null));
  end if;

  -- Read-only live switches (Super Admin at aal2; no control anywhere).
  if v_super then
    select s.real_booking_enabled into v_booking from public.booking_settings s where s.id;
    select s.live_supplier_confirmation_enabled into v_procurement from public.procurement_settings s where s.id;
    v_live := jsonb_build_object(
      'realBooking', jsonb_build_object('state', authz.switch_state(v_booking),
        'lastChange', authz.settings_last_change('settings.booking_changed', null, null,
                                                 array['real_booking_enabled'], 'bool')),
      'supplierConfirmation', jsonb_build_object('state', authz.switch_state(v_procurement),
        'lastChange', authz.settings_last_change('settings.procurement_changed', null, null,
                                                 array['live_supplier_confirmation_enabled'], 'bool')),
      'financeModes', coalesce((
        select jsonb_agg(jsonb_build_object(
          'legalEntityId', e.id, 'legalName', e.legal_name,
          'modes', (select jsonb_agg(jsonb_build_object(
                      'key', m.key,
                      'state', authz.switch_state((to_jsonb(f) ->> (m.key || '_live'))::boolean),
                      'lastChange', authz.settings_last_change('settings.finance_live_changed', e.id, e.id,
                                                               array[m.key || '_live'], 'bool'))
                      order by m.o)
                    from unnest(array['bank_transfer', 'upi', 'cash', 'cheque']) with ordinality m (key, o)))
          order by e.legal_name)
        from public.finance_live_settings f
        join public.legal_entities e on e.id = f.legal_entity_id
        where authz.holds_active_role('super_admin', e.id)), '[]'::jsonb));
  end if;

  if v_workflow is null and v_bitrix is null and v_live is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return jsonb_build_object('workflow', v_workflow, 'bitrix', v_bitrix, 'live', v_live);
end;
$$;

-- ===========================================================================
-- 10. Privileges (new functions only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function authz.search_mobile(text), authz.phone_search_enabled(), authz.phone_search_lead_reader(),
  authz.prune_phone_search_log(integer), public.phone_search_enabled(), public.crm_search_phone(text, text, integer)
from public, anon, authenticated, service_role;
grant execute on function public.phone_search_enabled(), public.crm_search_phone(text, text, integer) to authenticated;

commit;
