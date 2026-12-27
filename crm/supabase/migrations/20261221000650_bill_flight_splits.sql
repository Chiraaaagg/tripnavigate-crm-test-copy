-- TripNavigate CRM - issues batch 6 (bills, implementer B), 9 of 17: one
-- ticket confirmation over two flight bills; Accounts splits its cost.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000350_bill_flight_splits.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch: none (only the comments). Not behind a switch
-- of its own: the command refuses documents_off while customer documents are
-- Off, and a batch is shared only for a Deal billed per group.
--
-- Branch header (3 December 2026), renumbered:
--
-- TripNavigate CRM - Billing (release 2), S2: one ticket confirmation over
-- two flight bills - Accounts splits its cost by hand.
-- Contract: implementation/billing-2026-11-19/build-contract.md (frozen,
-- 3 Dec 2026) section 2.1 (owner decision D8, 3 Dec 2026: allow it, hold both
-- bills with flight_cost_split_needed until Accounts splits). Run on no
-- database yet.
--
-- The Flight desk's "Confirm tickets" command is NOT changed and the desk sees
-- nothing new. The hold is derived each time the bill rule runs
-- (authz.cdoc_group_totals / authz.cdoc_group_cost, 20261221000610), never
-- stored by a trigger.
--
-- New:
--   public.bill_flight_batch_splits - the split lines (one per flight group
--     the batch touches). Append-only except active -> superseded. RLS on,
--     restrictive require_valid_session, no table grant.
--   authz.bill_flight_batch_splits_guard() - that rule.
--   public.bill_flight_batch_split_save(p_batch_id uuid, p_lines jsonb,
--     p_reason text, p_request_id uuid) returns jsonb
--     {outcome: 'saved', batchId, splitNo, lines: [{billGroupId, costPaise,
--     customerTotalPaise | null}]}. Accounts only (authz.finance_require_accounts,
--     and no Purchase, Flight or Visa role in the company: authz.refund_pfv),
--     behind the customer documents switch. p_lines: exactly one line per
--     flight group the batch touches, whole paise as strings; costPaise sums
--     to the batch's supplier_cost_paise; on a flight-only batch
--     customerTotalPaise is required and sums to customer_total_paise,
--     otherwise it must be absent. p_reason 10 to 300 characters. A second
--     save supersedes the first, only while no Invoice of a touched group was
--     released on the current split (then: replace the bill first). Then the
--     bill rule runs for the Deal (authz.cdoc_auto_run, rule
--     flight_split_saved) so the holds clear in the same transaction.
--     Refusals: not_authorized 42501; not_found P0002; documents_off,
--     wrong_state (hint batchId: the batch is not shared or the Deal is not
--     billed per group; hint released: a touched bill was released on the
--     current split) 55000; invalid_input 22023 hints requestId, batchId,
--     lines, billGroupId, costPaise, customerTotalPaise, reason;
--     request_conflict PT409 (authz.finance_replay).
--     Audit accounts.bill_flight_split.saved: batch id, split number, group
--     ids, superseded split number; the reason in the audit reason column;
--     no amounts.
--   authz.cdoc_auto_on_flight_batch() trigger function, trigger
--     flight_ticket_batches_z_auto_bills_insert: after a new ticket batch, the
--     bill rule runs as a re-check (rule flight_tickets_changed; like
--     refund_changed at 20261205000210:687 it is a re-check name, never a
--     draft's auto_rule) when automatic bills are On and the Deal is in group
--     mode.
--
-- Lock order (contract D5): the Deal's finance head first
-- (authz.finance_lock_deal), then the split rows.
-- Forward-only. Rollback: a NEW migration dropping the trigger and revoking
-- the command; the table stays (history).

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Table
-- ===========================================================================

create table public.bill_flight_batch_splits (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null,
  deal_id uuid not null references public.deals (id),
  batch_id uuid not null,
  bill_group_id uuid not null references public.deal_bill_groups (id),
  cost_paise bigint not null check (cost_paise between 0 and 999999999999),
  customer_total_paise bigint check (customer_total_paise is null or customer_total_paise between 0 and 999999999999),
  split_no integer not null check (split_no between 1 and 9999),
  status text not null default 'active' check (status in ('active', 'superseded')),
  reason text not null check (char_length(reason) between 10 and 300 and reason = btrim(reason)),
  created_by uuid not null references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  request_id uuid not null,
  foreign key (legal_entity_id, batch_id) references public.flight_ticket_batches (legal_entity_id, id),
  unique (batch_id, split_no, bill_group_id)
);
create unique index bill_flight_batch_splits_one_active on public.bill_flight_batch_splits (batch_id, bill_group_id)
  where status = 'active';
create index bill_flight_batch_splits_deal_idx on public.bill_flight_batch_splits (deal_id, status);
create index bill_flight_batch_splits_group_idx on public.bill_flight_batch_splits (bill_group_id);
create index bill_flight_batch_splits_created_by_idx on public.bill_flight_batch_splits (created_by);
comment on table public.bill_flight_batch_splits is
  'Billing (20261221000650, contract 2.1): how Accounts split one ticket confirmation''s cost (and, flight-only, customer total) between the flight bills it covers. Append-only except active -> superseded. Staff-only money: never in a desk read. No table grant.';

create function authz.bill_flight_batch_splits_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'flight cost splits cannot be deleted' using errcode = '42501';
  end if;
  if old.status <> 'active' or new.status <> 'superseded'
     or (to_jsonb(new) - 'status') is distinct from (to_jsonb(old) - 'status') then
    raise exception 'a flight cost split can only be superseded' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger bill_flight_batch_splits_a_guard before update or delete on public.bill_flight_batch_splits
  for each row execute function authz.bill_flight_batch_splits_guard();

alter table public.bill_flight_batch_splits enable row level security;
create policy require_valid_session on public.bill_flight_batch_splits as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.bill_flight_batch_splits from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Command
-- ===========================================================================

create function public.bill_flight_batch_split_save(p_batch_id uuid, p_lines jsonb, p_reason text, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_batch public.flight_ticket_batches%rowtype;
  v_deal public.deals%rowtype;
  v_payload jsonb := jsonb_build_object('batchId', p_batch_id, 'lines', p_lines, 'reason', p_reason);
  v_result jsonb;
  v_version uuid;
  v_groups uuid[];
  v_reason text := btrim(coalesce(p_reason, ''), E' \t\r\n');
  v_flight_only boolean;
  v_line jsonb;
  v_gid uuid;
  v_ids uuid[] := array[]::uuid[];
  v_costs bigint[] := array[]::bigint[];
  v_custs bigint[] := array[]::bigint[];
  v_sum_cost bigint := 0;
  v_sum_cust bigint := 0;
  v_prev integer;
  v_last integer;
  v_prev_at timestamptz;
  v_no integer;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_batch_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'batchId';
  end if;
  select * into v_batch from public.flight_ticket_batches t where t.id = p_batch_id;
  if v_batch.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select * into v_deal from public.deals d where d.id = v_batch.deal_id;
  -- Accounts of the company, and no Purchase, Flight or Visa role in it (contract 2.1).
  perform authz.finance_require_accounts(v_deal.legal_entity_id, v_deal.is_synthetic);
  if authz.refund_pfv(v_deal.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.finance_lock_deal(v_deal.id);
  v_result := authz.finance_replay(v_deal.legal_entity_id, p_request_id, 'bill_flight_batch_split_save', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v_deal.legal_entity_id);

  -- The flight groups of the approved version this batch touches.
  select b.version_id into v_version from authz.dues_basis(v_deal.id) b where b.basis = 'approved' limit 1;
  if v_version is null or not authz.cdoc_group_mode(v_deal.id) then
    raise exception 'wrong_state' using errcode = '55000', hint = 'batchId';
  end if;
  select array_agg(distinct f.group_id) into v_groups
  from authz.cdoc_flight_batch_groups(v_deal.id, v_version) f where f.batch_id = p_batch_id;
  if coalesce(cardinality(v_groups), 0) < 2 then
    raise exception 'wrong_state' using errcode = '55000', hint = 'batchId';
  end if;

  if char_length(v_reason) not between 10 and 300 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) <> cardinality(v_groups) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'lines';
  end if;
  v_flight_only := v_batch.deal_kind = 'flight_only';
  for v_line in select e from jsonb_array_elements(p_lines) e loop
    if jsonb_typeof(v_line) <> 'object' or (v_line - 'billGroupId' - 'costPaise' - 'customerTotalPaise') <> '{}'::jsonb then
      raise exception 'invalid_input' using errcode = '22023', hint = 'lines';
    end if;
    v_gid := null;
    if jsonb_typeof(v_line -> 'billGroupId') = 'string'
       and (v_line ->> 'billGroupId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      v_gid := (v_line ->> 'billGroupId')::uuid;
    end if;
    if v_gid is null or not (v_gid = any (v_groups)) or v_gid = any (v_ids) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'billGroupId';
    end if;
    if jsonb_typeof(v_line -> 'costPaise') is distinct from 'string' or (v_line ->> 'costPaise') !~ '^(0|[1-9][0-9]{0,11})$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'costPaise';
    end if;
    v_ids := v_ids || v_gid;
    v_costs := v_costs || (v_line ->> 'costPaise')::bigint;
    v_sum_cost := v_sum_cost + (v_line ->> 'costPaise')::bigint;
    if v_flight_only then
      if jsonb_typeof(v_line -> 'customerTotalPaise') is distinct from 'string'
         or (v_line ->> 'customerTotalPaise') !~ '^(0|[1-9][0-9]{0,11})$' then
        raise exception 'invalid_input' using errcode = '22023', hint = 'customerTotalPaise';
      end if;
      v_custs := v_custs || (v_line ->> 'customerTotalPaise')::bigint;
      v_sum_cust := v_sum_cust + (v_line ->> 'customerTotalPaise')::bigint;
    elsif v_line ? 'customerTotalPaise' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'customerTotalPaise';
    else
      v_custs := v_custs || null::bigint;
    end if;
  end loop;
  if v_sum_cost <> v_batch.supplier_cost_paise then
    raise exception 'invalid_input' using errcode = '22023', hint = 'costPaise';
  end if;
  if v_flight_only and v_sum_cust <> v_batch.customer_total_paise then
    raise exception 'invalid_input' using errcode = '22023', hint = 'customerTotalPaise';
  end if;

  -- The current split may be replaced only while no bill it touches was released on it.
  select max(sp.split_no) filter (where sp.status = 'active'), max(sp.split_no) into v_prev, v_last
  from public.bill_flight_batch_splits sp where sp.batch_id = p_batch_id;
  if v_prev is not null then
    select min(sp.created_at) into v_prev_at from public.bill_flight_batch_splits sp
    where sp.batch_id = p_batch_id and sp.split_no = v_prev;
    if exists (select 1 from public.customer_documents c
               where c.deal_id = v_deal.id and c.kind = 'invoice' and c.status = 'released' and c.released_at >= v_prev_at
                 and (c.bill_group_id = any (v_groups)
                      or c.bill_group_id in (select sp.bill_group_id from public.bill_flight_batch_splits sp
                                             where sp.batch_id = p_batch_id and sp.status = 'active'))) then
      raise exception 'wrong_state' using errcode = '55000', hint = 'released';
    end if;
    update public.bill_flight_batch_splits sp set status = 'superseded'
    where sp.batch_id = p_batch_id and sp.status = 'active';
  end if;
  v_no := coalesce(v_last, 0) + 1;
  insert into public.bill_flight_batch_splits (legal_entity_id, deal_id, batch_id, bill_group_id, cost_paise, customer_total_paise,
    split_no, reason, created_by, request_id)
  select v_deal.legal_entity_id, v_deal.id, p_batch_id, u.gid, u.cost, u.cust, v_no, v_reason, (select auth.uid()), p_request_id
  from unnest(v_ids, v_costs, v_custs) u(gid, cost, cust);

  perform authz.write_audit('accounts.bill_flight_split.saved', v_deal.legal_entity_id, v_deal.branch_id, 'flight_ticket_batch',
    p_batch_id, v_reason, jsonb_build_object('batchId', p_batch_id, 'splitNo', v_no, 'groupIds', to_jsonb(v_ids),
      'supersededSplitNo', v_prev));
  v_result := jsonb_build_object('outcome', 'saved', 'batchId', p_batch_id, 'splitNo', v_no,
    'lines', (select jsonb_agg(jsonb_build_object('billGroupId', u.gid, 'costPaise', u.cost::text,
                                                  'customerTotalPaise', u.cust::text) order by u.n)
              from unnest(v_ids, v_costs, v_custs) with ordinality u(gid, cost, cust, n)));
  -- Contract 2.1: the bill rule runs now, so the holds clear in this transaction
  -- (a no-op while automatic bills are Off; a hand-made draft clears on Refresh).
  perform authz.cdoc_auto_run(v_deal.id, 'flight_split_saved');
  return authz.finance_remember(v_deal.legal_entity_id, p_request_id, 'bill_flight_batch_split_save', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 3. Re-check after a new ticket batch
-- ===========================================================================

create function authz.cdoc_auto_on_flight_batch() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not authz.cdoc_auto_on(new.legal_entity_id) or not authz.cdoc_group_mode(new.deal_id) then
    return null;
  end if;
  perform authz.cdoc_auto_run(new.deal_id, 'flight_tickets_changed');
  return null;
end;
$$;
create trigger flight_ticket_batches_z_auto_bills_insert after insert on public.flight_ticket_batches
  for each row execute function authz.cdoc_auto_on_flight_batch();

-- ===========================================================================
-- 4. Grants
-- ===========================================================================

revoke all on function authz.bill_flight_batch_splits_guard(), authz.cdoc_auto_on_flight_batch()
  from public, anon, authenticated, service_role;
revoke all on function public.bill_flight_batch_split_save(uuid, jsonb, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.bill_flight_batch_split_save(uuid, jsonb, text, uuid) to authenticated;

commit;
