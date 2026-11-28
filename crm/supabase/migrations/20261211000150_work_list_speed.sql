-- TripNavigate CRM - work list speed (Deals work filters follow-up).
--
-- Why: the 10,000-Deal speed test (tests/supabase/speed-deals-filters.real.test.ts,
-- seed scripts/perf/deals-filters-volume.sql, CI run 46185756952) measured
-- my_work_list('drafts') at about 2.0 s (Sales owner) / 3.4 s (branch Manager)
-- and my_work_list('missing_details') at about 4.8 s / 8.9 s, against a 300 ms
-- p95 budget. The Home read (three arguments) is already live with the same
-- predicates, and my_work_counts() does the same work for the Home numbers.
--
-- Root cause: both kinds called authz.can_edit_booking_draft (about ten nested
-- definer SQL functions) for EVERY draft of the database, and missing_details
-- also called authz.booking_issues (about twenty more) for every editable
-- draft, before sorting and keeping one page. Cost grew with the number of
-- drafts, not with the page size.
--
-- What changes (results identical: same rows, order, cursor, role and branch
-- rules, refusals and Home numbers):
--   1. public.my_work_list(text, jsonb, integer, boolean), drafts and
--      missing_details only: one ordered scan with the original cheap
--      predicates plus a condition that can_edit_booking_draft implies (owner,
--      active sales assignee or active manager of the Deal's branch); the two
--      function checks then run row by row in page order and stop when the
--      page (limit + 1) is full. Missing details first tries a few cheap
--      checks that are each exactly one of booking_issues' own conditions; any
--      true one means booking_issues would return at least that code, so the
--      full call is made only when none holds. returned, needs_booking,
--      quotation kinds, cursor checks and the row allowlist are unchanged.
--      The three-argument read calls this one, so it speeds up too (its body,
--      20261211000100, is unchanged and not re-created).
--   2. public.my_work_counts(), the drafts scan only: can_edit_booking_draft is
--      evaluated once per group of drafts that share every fact it reads (the
--      caller, the Deal's entity, branch, removed flag, owner, and the caller's
--      active assignments on the Deal); booking_issues only where the same
--      cheap checks find nothing. waitingForMe, missingDetails and
--      draftsToContinue keep their values; every other number is untouched.
--
-- No new index: drafts are read through booking_versions_one_draft
-- (deal_id where status = 'draft', 20261004000100), the partial index plan 3.3
-- asked for, and the deals primary key.
--
-- Permissions: unchanged. Both functions stay security definer with an empty
-- search path; create or replace keeps their owners and grants (my_work_list
-- four-argument: authenticated only, 20261211000100; my_work_counts as
-- before). Signatures unchanged, so the generated database types do not
-- change. Reads write nothing.
--
-- Rollback (forward-only): a NEW migration that restores the two cited bodies.
-- No data changes.

begin;
set local lock_timeout = '15s';

-- public.my_work_list(text, jsonb, integer, boolean): body from
-- 20261211000100_deals_work_filters_switch.sql:366; only the drafts / missing_details
-- block (marked "Work list speed") and the v_r declaration change.
create or replace function public.my_work_list(p_kind text, p_after jsonb, p_limit integer, p_oldest_first boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_sales boolean;
  v_manager boolean;
  v_limit integer := coalesce(p_limit, 20);
  v_after_since timestamptz;
  v_after_deal uuid;
  v_page jsonb;
  v_n integer;
  v_last jsonb;
  -- Deals work filters: true = longest waiting first (since asc); false = the B1-3 order (since desc).
  v_asc boolean := coalesce(p_oldest_first, false);
  v_r record;  -- Work list speed (20261211000150)
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('drafts', 'missing_details', 'returned', 'needs_booking', 'quotation_drafts', 'accepted_to_link') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
  end if;
  if v_limit not between 1 and 50 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'limit';
  end if;
  if p_after is not null and jsonb_typeof(p_after) <> 'null' then
    begin
      if jsonb_typeof(p_after) <> 'object' or jsonb_typeof(p_after -> 'since') is distinct from 'string'
         or jsonb_typeof(p_after -> case when p_kind in ('quotation_drafts', 'accepted_to_link') then 'quotationId' else 'dealId' end) is distinct from 'string'  -- Batch 3
         or exists (select 1 from jsonb_object_keys(p_after) k where k not in ('since', case when p_kind in ('quotation_drafts', 'accepted_to_link') then 'quotationId' else 'dealId' end)) then
        raise exception 'bad cursor';
      end if;
      v_after_since := (p_after ->> 'since')::timestamptz;
      v_after_deal := coalesce(p_after ->> 'dealId', p_after ->> 'quotationId')::uuid;  -- Batch 3
    exception when others then
      raise exception 'invalid_input' using errcode = '22023', hint = 'after';
    end;
  end if;

  -- The same role booleans as my_work_counts.
  select
    bool_or(m.role_code = 'sales' and authz.holds_active_role('sales', m.legal_entity_id)),
    bool_or(m.role_code = 'manager' and authz.holds_active_role('manager', m.legal_entity_id))
  into v_sales, v_manager
  from public.memberships m where m.user_id = v_uid and m.status = 'active';
  if not (coalesce(v_sales, false) or coalesce(v_manager, false)) then
    return jsonb_build_object('applies', false);
  end if;

  -- Batch 3 (FP-081): the quotation rows of work_drafts_list (one predicate
  -- source, authz.work_quotation_rows), so the list length equals the count.
  if p_kind in ('quotation_drafts', 'accepted_to_link') then
    select coalesce(jsonb_agg(jsonb_build_object('quotationId', r.quotation_id, 'versionId', r.version_id, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.quotation_id), '[]'::jsonb)
    into v_page
    from (
      select w.quotation_id, w.version_id, w.since
      from authz.work_quotation_rows() w
      where (case when p_kind = 'quotation_drafts' then w.to_finish else w.accepted_not_linked end)
        and (v_after_since is null
             or (case when v_asc then w.since > v_after_since else w.since < v_after_since end)
             or (w.since = v_after_since and w.quotation_id > v_after_deal))
      order by case when v_asc then w.since end, case when not v_asc then w.since end desc, w.quotation_id
      limit v_limit + 1
    ) r;
    v_n := jsonb_array_length(v_page);
    if v_n > v_limit then
      v_last := v_page -> (v_limit - 1);
    end if;
    return jsonb_build_object(
      'applies', true,
      'available', true,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object('quotationId', q.id, 'versionId', e.x -> 'versionId', 'reference', q.reference,
                   'title', q.title,
                   'subjectKind', case when q.lead_id is not null then 'lead'
                                       when q.referral_draft_id is not null then 'referral' else 'deal' end,
                   'subjectReference', coalesce((select l.reference from public.crm_leads l where l.id = q.lead_id),
                                                (select d.reference from public.deals d where d.id = q.deal_id),
                                                (select rd.reference from public.referral_drafts rd where rd.id = q.referral_draft_id)),
                   'since', e.x -> 'since') order by e.ord)
        from jsonb_array_elements(v_page) with ordinality as e(x, ord)
        join public.quotations q on q.id = (e.x ->> 'quotationId')::uuid
        where e.ord <= v_limit), '[]'::jsonb),
      'hasMore', v_n > v_limit,
      'next', case when v_n > v_limit
                   then jsonb_build_object('since', v_last -> 'since', 'quotationId', v_last -> 'quotationId') end);
  end if;

  if p_kind in ('drafts', 'missing_details') then
    -- Work list speed (20261211000150): the same rows in the same order, but
    -- the per-row checks run only until the page is full. The scan below keeps
    -- every original predicate except the two function calls, and adds one
    -- cheap condition that can_edit_booking_draft implies (Deal owner, active
    -- sales assignee, or an active manager membership of the Deal's branch);
    -- can_edit_booking_draft and booking_issues are then called row by row in
    -- the page order, so a page costs about limit + 1 calls, not one per draft.
    v_page := '[]'::jsonb;
    v_n := 0;
    for v_r in
      select v.id as version_id, v.deal_id, v.version_no, v.updated_at as since
      from public.booking_versions v
      join public.deals d on d.id = v.deal_id
      where v.status = 'draft' and d.removed_at is null
        and (v_after_since is null
             or (case when v_asc then v.updated_at > v_after_since else v.updated_at < v_after_since end)
             or (v.updated_at = v_after_since and v.deal_id > v_after_deal))
        and (d.owner_user_id = v_uid
             or exists (select 1 from public.deal_assignments a
                        where a.deal_id = d.id and a.user_id = v_uid and a.assignment_kind = 'sales' and a.ended_at is null)
             or exists (select 1 from public.memberships m
                        where m.user_id = v_uid and m.legal_entity_id = d.legal_entity_id and m.branch_id = d.branch_id
                          and m.role_code = 'manager' and m.status = 'active'))
      order by case when v_asc then v.updated_at end, case when not v_asc then v.updated_at end desc, v.deal_id
    loop
      continue when not coalesce(authz.can_edit_booking_draft(v_r.deal_id), false);
      -- Missing details: a cheap check that is exactly one of booking_issues'
      -- own conditions first (any one of them true means a code is present);
      -- booking_issues itself only when none of them holds.
      continue when p_kind = 'missing_details'
        and not coalesce((select (not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
                             or (not d.is_synthetic
                                 and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours'))
                             or (v.service_type = 'package'
                                 and (not exists (select 1 from public.service_item_facts f where f.booking_version_id = v.id)
                                      or not exists (select 1 from public.booking_version_contacts c where c.booking_version_id = v.id)
                                      or not exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
                                      or v.trip_destination is null or v.trip_scope is null or v.trip_start is null or v.trip_end is null))
                             or (v.service_type is distinct from 'package' and (v.hotel_name is null or v.city is null)))
                          from public.booking_versions v join public.deals d on d.id = v.deal_id
                          where v.id = v_r.version_id), false)
        and not coalesce(cardinality(authz.booking_issues(v_r.version_id)) > 0, false);
      v_page := v_page || jsonb_build_array(jsonb_build_object('dealId', v_r.deal_id, 'versionNo', v_r.version_no, 'since', v_r.since));
      v_n := v_n + 1;
      exit when v_n > v_limit;
    end loop;
  elsif p_kind = 'returned' then
    select coalesce(jsonb_agg(jsonb_build_object('dealId', r.deal_id, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.deal_id), '[]'::jsonb)
    into v_page
    from (
      select x.deal_id, x.since from (
        select d.id as deal_id, max(coalesce(rv.reviewed_at, rv.updated_at)) as since
        from public.deals d
        join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
        join public.accounts_booking_reviews rv on rv.booking_version_id = v.id and rv.status = 'returned'
        where d.removed_at is null
          and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
               or authz.is_branch_sales_manager(d.id))
        group by d.id
      ) x
      where v_after_since is null
         or (case when v_asc then x.since > v_after_since else x.since < v_after_since end)
         or (x.since = v_after_since and x.deal_id > v_after_deal)
      order by case when v_asc then x.since end, case when not v_asc then x.since end desc, x.deal_id
      limit v_limit + 1
    ) r;
  else
    if not coalesce((select s.intake_prompt_enabled from public.workflow_settings s where s.id), false) then
      return jsonb_build_object('applies', true, 'available', false, 'reason', 'switched_off');
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('dealId', r.deal_id, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.deal_id), '[]'::jsonb)
    into v_page
    from (
      select d.id as deal_id, coalesce(d.source_modified_at, d.created_at) as since
      from public.deals d
      where d.source_system = 'bitrix' and d.removed_at is null
        and authz.deal_in_trigger_stage(d.id)
        and not exists (select 1 from public.booking_versions v where v.deal_id = d.id)
        and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
             or authz.is_branch_sales_manager(d.id))
        and (v_after_since is null
             or (case when v_asc then coalesce(d.source_modified_at, d.created_at) > v_after_since
                      else coalesce(d.source_modified_at, d.created_at) < v_after_since end)
             or (coalesce(d.source_modified_at, d.created_at) = v_after_since and d.id > v_after_deal))
      order by case when v_asc then coalesce(d.source_modified_at, d.created_at) end,
               case when not v_asc then coalesce(d.source_modified_at, d.created_at) end desc, d.id
      limit v_limit + 1
    ) r;
  end if;

  v_n := jsonb_array_length(v_page);
  if v_n > v_limit then
    v_last := v_page -> (v_limit - 1);
  end if;
  return jsonb_build_object(
    'applies', true,
    'available', true,
    'rows', coalesce((
      select jsonb_agg(
               jsonb_build_object('dealId', d.id, 'reference', d.reference, 'title', d.title, 'branchId', d.branch_id,
                                  'since', e.x -> 'since')
               || case when p_kind in ('drafts', 'missing_details')
                       then jsonb_build_object('versionNo', e.x -> 'versionNo') else '{}'::jsonb end
               order by e.ord)
      from jsonb_array_elements(v_page) with ordinality as e(x, ord)
      join public.deals d on d.id = (e.x ->> 'dealId')::uuid
      where e.ord <= v_limit), '[]'::jsonb),
    'hasMore', v_n > v_limit,
    'next', case when v_n > v_limit
                 then jsonb_build_object('since', v_last -> 'since', 'dealId', v_last -> 'dealId') end);
end;
$$;

-- public.my_work_counts(): body from 20261205000750_closed_tasks_work_lists.sql:206;
-- only the drafts scan (marked "Work list speed") changes.
create or replace function public.my_work_counts() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
  -- Accounts phase 3 (20261205000750): a task closed by a service removal (LD31) is not open work;
  -- every task read below reads open tasks only.
declare
  v_uid uuid := (select auth.uid());
  v_sales boolean;
  v_manager boolean;
  v_purchase boolean;
  v_flight boolean;
  -- B1.1c
  v_visa boolean;
  v_visa_waiting integer;
  v_accounts boolean;
  v_waiting integer := 0;
  v_returned integer := 0;
  v_missing integer := 0;
  v_intake integer := 0;
  v_receipts integer;
  v_requests integer;
  -- Batch 1 B1-3
  v_drafts integer;
  v_n integer;
  -- Batch 3
  v_to_finish integer;
  v_to_link integer;
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select
    bool_or(m.role_code = 'sales' and authz.holds_active_role('sales', m.legal_entity_id)),
    bool_or(m.role_code = 'manager' and authz.holds_active_role('manager', m.legal_entity_id)),
    bool_or(m.role_code = 'purchase' and authz.holds_active_role('purchase', m.legal_entity_id)),
    bool_or(m.role_code = 'flight' and authz.holds_active_role('flight', m.legal_entity_id)),
    bool_or(m.role_code = 'visa' and authz.holds_active_role('visa', m.legal_entity_id)),
    bool_or(m.role_code = 'accounts' and authz.holds_active_role('accounts', m.legal_entity_id)
            and not authz.holds_role('purchase', m.legal_entity_id))
  into v_sales, v_manager, v_purchase, v_flight, v_visa, v_accounts
  from public.memberships m where m.user_id = v_uid and m.status = 'active';

  -- Sales / Manager: drafts the caller may edit, their repair subset,
  -- returned reviews, and (while the prompt is on) confirmed Bitrix Deals
  -- without a booking.
  if coalesce(v_sales, false) or coalesce(v_manager, false) then
    -- Batch 1 B1-3 (Echo L7): one scan gives the existing counts and the
    -- drafts the caller may continue, exactly the rows of
    -- my_work_list('drafts') (Deals removed by the sync are left out; the
    -- deals join is one-to-one, so waitingForMe and missingDetails keep
    -- their values).
    -- Work list speed (20261211000150): the same three numbers with far fewer
    -- function calls. can_edit_booking_draft(deal) reads only the caller, the
    -- Deal's entity, branch, removed_at and owner, and the caller's active
    -- assignments on the Deal (any kind / sales); drafts are grouped by exactly
    -- those facts and the function is called once per group, on one Deal of the
    -- group. booking_issues is called only for drafts where none of the cheap
    -- checks below (each exactly one of its own conditions) already finds an
    -- issue.
    with draft as materialized (
      select v.id as version_id, v.deal_id, d.legal_entity_id, d.branch_id,
             d.removed_at is null as live,
             d.owner_user_id is null as unowned,
             coalesce(d.owner_user_id = v_uid, false) as own,
             exists (select 1 from public.deal_assignments a
                     where a.deal_id = d.id and a.user_id = v_uid and a.ended_at is null) as assigned,
             exists (select 1 from public.deal_assignments a
                     where a.deal_id = d.id and a.user_id = v_uid and a.assignment_kind = 'sales' and a.ended_at is null) as sales_assigned
      from public.booking_versions v
      join public.deals d on d.id = v.deal_id
      where v.status = 'draft'
    ), editable as materialized (
      select x.legal_entity_id, x.branch_id, x.live, x.unowned, x.own, x.assigned, x.sales_assigned
      from draft x
      group by x.legal_entity_id, x.branch_id, x.live, x.unowned, x.own, x.assigned, x.sales_assigned
      having coalesce(authz.can_edit_booking_draft((array_agg(x.deal_id))[1]), false)
    )
    select count(*),
           count(*) filter (where coalesce((not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
                                          or (not d.is_synthetic
                                              and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours'))
                                          or (v.service_type = 'package'
                                              and (not exists (select 1 from public.service_item_facts f where f.booking_version_id = v.id)
                                                   or not exists (select 1 from public.booking_version_contacts c where c.booking_version_id = v.id)
                                                   or not exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
                                                   or v.trip_destination is null or v.trip_scope is null or v.trip_start is null or v.trip_end is null))
                                          or (v.service_type is distinct from 'package' and (v.hotel_name is null or v.city is null))), false)
                              or cardinality(authz.booking_issues(v.id)) > 0),
           count(*) filter (where x.live)
    into v_waiting, v_missing, v_drafts
    from draft x
    join editable g on g.legal_entity_id = x.legal_entity_id and g.branch_id = x.branch_id and g.live = x.live
                   and g.unowned = x.unowned and g.own = x.own and g.assigned = x.assigned
                   and g.sales_assigned = x.sales_assigned
    join public.booking_versions v on v.id = x.version_id
    join public.deals d on d.id = x.deal_id;
    select count(distinct d.id) into v_returned
    from public.deals d
    join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
    join public.accounts_booking_reviews rv on rv.booking_version_id = v.id and rv.status = 'returned'
    where d.removed_at is null
      and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
           or authz.is_branch_sales_manager(d.id));
    -- Batch 3 (FP-081): exactly the rows of my_work_list('quotation_drafts' / 'accepted_to_link').
    select count(*) filter (where w.to_finish), count(*) filter (where w.accepted_not_linked)
    into v_to_finish, v_to_link
    from authz.work_quotation_rows() w;
    if coalesce((select s.intake_prompt_enabled from public.workflow_settings s where s.id), false) then
      select count(*) into v_intake
      from public.deals d
      where d.source_system = 'bitrix' and d.removed_at is null
        and authz.deal_in_trigger_stage(d.id)
        and not exists (select 1 from public.booking_versions v where v.deal_id = d.id)
        and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
             or authz.is_branch_sales_manager(d.id));
    end if;
  end if;

  -- Purchase: readable not-started purchase tasks plus own in-progress tasks.
  if coalesce(v_purchase, false) then
    select count(*) into v_n from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    where ((t.department = 'purchase' and t.status = 'not_started' and authz.can_read_purchase_task(t.id))
        or (t.status = 'in_progress' and t.assignee_user_id = v_uid and t.department = 'purchase'));
    v_waiting := v_waiting + v_n;
  end if;
  -- Flight build (20261201000150): flight work is counted only by
  -- flight_home_counts() (its own Home rows), never in waitingForMe.

  -- B1.1c Visa & Passport desk: readable not-started desk tasks plus own in-progress ones.
  if coalesce(v_visa, false) then
    select count(*) into v_visa_waiting from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    where ((t.department = 'visa' and t.status = 'not_started' and authz.can_read_visa_task(t.id))
        or (t.status = 'in_progress' and t.assignee_user_id = v_uid and t.department = 'visa'));
    v_waiting := v_waiting + v_visa_waiting;
  end if;

  -- Accounts: accounts_queue('needs_review') row count and recorded receipts
  -- by someone else, over the queue's gate (entity x synthetic flag).
  if coalesce(v_accounts, false) then
    with gate as materialized (
      select e.id as legal_entity_id, s.is_synthetic
      from public.legal_entities e
      cross join (values (true), (false)) as s(is_synthetic)
      where authz.can_accounts(e.id)
        and authz.finance_gate_issue(e.id, s.is_synthetic) is null
    )
    select
      (select count(*)
       from public.deals d
       join gate g on g.legal_entity_id = d.legal_entity_id and g.is_synthetic = d.is_synthetic
       join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
       left join public.accounts_booking_reviews rv on rv.booking_version_id = v.id
       where coalesce(rv.status, 'pending') = 'pending'),
      (select count(*)
       from public.customer_receipts r
       join public.deals d on d.id = r.deal_id
       join gate g on g.legal_entity_id = d.legal_entity_id and g.is_synthetic = d.is_synthetic
       where r.status = 'recorded' and r.recorded_by <> v_uid)
    into v_n, v_receipts;
    v_waiting := v_waiting + v_n;
  end if;

  -- Purchase build, Track B: real items waiting for the caller's approval
  -- (Accounts and Manager); null without either role.
  v_requests := (authz.sm_home_counts() ->> 'requestsToApprove')::integer;

  return jsonb_build_object(
    'waitingForMe', v_waiting,
    'returnedToMe', v_returned,
    'missingDetails', v_missing,
    'intakeNeeded', v_intake,
    'receiptsToVerify', v_receipts,
    'requestsToApprove', v_requests,
    -- B1.1c (freeze note 3.1): null when not applicable.
    'visaTasksWaiting', v_visa_waiting,
    'claimsToProcess', authz.finance_claims_to_process_count(),
    'expensesToReview', authz.finance_expenses_to_review_count(),
    -- Batch 1 B1-3: null when the caller holds no active Sales or Manager role.
    'draftsToContinue', v_drafts,
    -- Batch 3 (FP-081): null when the caller holds no active Sales or Manager role.
    'quotationDraftsToFinish', v_to_finish,
    'acceptedQuotesToLink', v_to_link);
end;
$$;

commit;
