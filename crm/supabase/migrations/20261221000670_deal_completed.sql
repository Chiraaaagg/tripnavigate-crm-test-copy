-- TripNavigate CRM - issues batch 6 (bills, implementer B), 11 of 17: "Deal
-- completed", and group bills released when it turns true.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7.2 (D10) and 7.3 (frozen 16 December
-- 2026). New file (no billing branch source).
--
-- What changes:
--   1. authz.deal_completed(p_deal uuid) returns boolean. True when:
--        * the Deal has a confirmed booking version;
--        * it has at least one service item with state <> 'cancelled';
--        * every such item has at least one open task (closed_state null) and
--          every open task of those items is done;
--        * no booking change request is requested, returned, approved or
--          submitted (the list of authz.deal_change_open,
--          20261205000620:226; a draft change request does not count).
--      "Done" (interpretation, reported to the lead): status 'completed', or
--      for a Purchase task status 'supplier_confirmed'. Purchase tasks can
--      never be 'completed' (constraint fulfilment_tasks_completed_department,
--      20261201000100:51: completed only for visa and flight), so the
--      literal rule of 7.3 would never be true for a Deal with a hotel,
--      transfer or activity. supplier_confirmed is the Purchase desk's
--      "Completed" tab (issues batch 5, contract-batch5-queues.md:298).
--      Tasks closed as withdrawn or cancelled (closed_state) are ignored.
--   2. Table public.deal_completions (deal_id primary key, legal_entity_id,
--      branch_id, first_completed_at not null, completed_at, updated_at).
--      completed_at is null while the Deal is open again. RLS on with the
--      restrictive valid-session policy, no table privilege. Written only by
--      the trigger function below. public.deals is not altered.
--   3. Trigger function authz.deal_completion_touch(): recomputes
--      authz.deal_completed for the row's Deal, upserts or clears
--      completed_at, and when it turns true while automatic bills are On
--      (authz.cdoc_auto_on) runs authz.cdoc_auto_run(deal, 'deal_completed')
--      (never raises, 20261205000210:596), which releases the ready group
--      Invoices in the same transaction (20261221000630, D10). Audit
--      deal.completed / deal.reopened as system rows ({by: 'crm', rule:
--      'deal_completed'}, ids only).
--      Triggers (AFTER, per row):
--        fulfilment_tasks  AFTER INSERT OR UPDATE OF status, closed_state
--        service_items     AFTER INSERT OR UPDATE OF state
--        booking_change_requests AFTER INSERT OR UPDATE OF status
--      Contract 7.3 names the two UPDATE triggers; the INSERT triggers and
--      the change request trigger (small addition, reported) keep
--      deal_completions from going stale when a service or a change request
--      is added. The reads use authz.deal_completed live in any case.
--   4. public.deal_completion(p_deal_id uuid) returns jsonb: for anyone who
--      can read the Deal (authz.can_read_deal); null otherwise.
--      {completed, completedAt, openServices}. No money; safe for desks.
--      openServices = live service items whose task work is not done.
--
-- Existing records: deal_completions starts empty. A Deal already complete
-- before this migration gets its row at its next task, service or change
-- request write; the reads compute live, so nothing reads wrong meanwhile.
-- Nothing is released for such a Deal until that write (and only while the
-- bill switches are On).
--
-- Not behind a switch: the table and the read are harmless; the release step
-- runs only while documents and automatic bills are On.
--
-- Refusal tokens: none (the read returns null; the trigger never raises for
-- the bill run, which records failures in cdoc_auto_pending).
-- Rollback (forward-only): a NEW migration dropping the three triggers
-- (deal_completions then stops changing; nothing else reads it except the
-- reads of 20261221000750) and revoking public.deal_completion.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. The rule
-- ===========================================================================

create function authz.deal_completed(p_deal uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_deal is not null
    and exists (select 1 from public.booking_versions v where v.deal_id = p_deal and v.status = 'confirmed')
    and exists (select 1 from public.service_items i where i.deal_id = p_deal and i.state <> 'cancelled')
    and not exists (
      select 1 from public.service_items i
      where i.deal_id = p_deal and i.state <> 'cancelled'
        and (not exists (select 1 from public.fulfilment_tasks t
                         where t.service_item_id = i.id and t.closed_state is null)
             or exists (select 1 from public.fulfilment_tasks t
                        where t.service_item_id = i.id and t.closed_state is null
                          and not (t.status = 'completed' or (t.department = 'purchase' and t.status = 'supplier_confirmed')))))
    and not exists (select 1 from public.booking_change_requests r
                    where r.deal_id = p_deal and r.status in ('requested', 'returned', 'approved', 'submitted'))
$$;

comment on function authz.deal_completed(uuid) is
  'Issues batch 6 (20261221000670): the Deal is completed: a confirmed version, at least one live service, every live service has open tasks and all are done (completed; Purchase: supplier_confirmed), no live change request. Internal; no grant.';

-- Live services whose task work is not done (the read's openServices).
create function authz.deal_open_services(p_deal uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.service_items i
  where i.deal_id = p_deal and i.state <> 'cancelled'
    and (not exists (select 1 from public.fulfilment_tasks t
                     where t.service_item_id = i.id and t.closed_state is null)
         or exists (select 1 from public.fulfilment_tasks t
                    where t.service_item_id = i.id and t.closed_state is null
                      and not (t.status = 'completed' or (t.department = 'purchase' and t.status = 'supplier_confirmed'))))
$$;

-- ===========================================================================
-- 2. Table
-- ===========================================================================

create table public.deal_completions (
  deal_id uuid primary key,
  legal_entity_id uuid not null,
  branch_id uuid not null,
  first_completed_at timestamptz not null,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id)
);
create index deal_completions_entity_branch_idx on public.deal_completions (legal_entity_id, branch_id, deal_id);
comment on table public.deal_completions is
  'Issues batch 6 (20261221000670): when a Deal first turned completed and whether it is completed now (completed_at null = open again). Written only by authz.deal_completion_touch. No table grant.';

alter table public.deal_completions enable row level security;
create policy require_valid_session on public.deal_completions as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.deal_completions from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. Trigger
-- ===========================================================================

create function authz.deal_completion_touch() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_now boolean;
  v_row public.deal_completions%rowtype;
begin
  select * into v_deal from public.deals d where d.id = new.deal_id;
  if v_deal.id is null then
    return null;
  end if;
  v_now := coalesce(authz.deal_completed(v_deal.id), false);
  select * into v_row from public.deal_completions c where c.deal_id = v_deal.id for update;
  if v_now and (v_row.deal_id is null or v_row.completed_at is null) then
    insert into public.deal_completions as c (deal_id, legal_entity_id, branch_id, first_completed_at, completed_at)
    values (v_deal.id, v_deal.legal_entity_id, v_deal.branch_id, now(), now())
    on conflict (deal_id) do update set completed_at = now(), updated_at = now();
    perform authz.write_system_audit('deal.completed', v_deal.legal_entity_id, v_deal.branch_id, 'deal', v_deal.id,
      'deal_completed', jsonb_build_object('dealId', v_deal.id));
    if authz.cdoc_auto_on(v_deal.legal_entity_id) then
      perform authz.cdoc_auto_run(v_deal.id, 'deal_completed');
    end if;
  elsif not v_now and v_row.completed_at is not null then
    update public.deal_completions c set completed_at = null, updated_at = now() where c.deal_id = v_deal.id;
    perform authz.write_system_audit('deal.reopened', v_deal.legal_entity_id, v_deal.branch_id, 'deal', v_deal.id,
      'deal_completed', jsonb_build_object('dealId', v_deal.id));
  end if;
  return null;
end;
$$;

create trigger fulfilment_tasks_z_deal_completion_insert after insert on public.fulfilment_tasks
  for each row execute function authz.deal_completion_touch();
create trigger fulfilment_tasks_z_deal_completion_update after update of status, closed_state on public.fulfilment_tasks
  for each row when (old.status is distinct from new.status or old.closed_state is distinct from new.closed_state)
  execute function authz.deal_completion_touch();
create trigger service_items_z_deal_completion_insert after insert on public.service_items
  for each row execute function authz.deal_completion_touch();
create trigger service_items_z_deal_completion_update after update of state on public.service_items
  for each row when (old.state is distinct from new.state)
  execute function authz.deal_completion_touch();
create trigger booking_change_requests_z_deal_completion_insert after insert on public.booking_change_requests
  for each row execute function authz.deal_completion_touch();
create trigger booking_change_requests_z_deal_completion_update after update of status on public.booking_change_requests
  for each row when (old.status is distinct from new.status)
  execute function authz.deal_completion_touch();

-- ===========================================================================
-- 4. Read
-- ===========================================================================

create function public.deal_completion(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_completed boolean;
begin
  if not coalesce(authz.session_ok(), false) or p_deal_id is null
     or not coalesce(authz.can_read_deal(p_deal_id), false) then
    return null;
  end if;
  v_completed := coalesce(authz.deal_completed(p_deal_id), false);
  return jsonb_build_object(
    'completed', v_completed,
    'completedAt', case when v_completed
                        then (select c.completed_at from public.deal_completions c where c.deal_id = p_deal_id) end,
    'openServices', authz.deal_open_services(p_deal_id));
end;
$$;

comment on function public.deal_completion(uuid) is
  'Issues batch 6 (20261221000670): {completed, completedAt, openServices} for anyone who can read the Deal. No money; safe for every desk.';

revoke all on function authz.deal_completed(uuid), authz.deal_open_services(uuid), authz.deal_completion_touch(),
  public.deal_completion(uuid)
from public, anon, authenticated, service_role;
grant execute on function public.deal_completion(uuid) to authenticated;

commit;
