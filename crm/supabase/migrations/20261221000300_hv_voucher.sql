-- TripNavigate CRM - issues batch 6 (hotel voucher sent by Sales, item 25),
-- implementer A: who may send, the payment gate, the Deal's vouchers read, the
-- send command and the Purchase "Ready for customer" command.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 3 (D11), 4 and 6.8 (frozen
-- 16 December 2026).
--
-- What changes:
--   1. New authz.hv_can_send(uuid): the Deal's Sales owner or assignee with
--      the money-card right (authz.finance_claim_sales_ok), or the Deal's
--      branch Manager (authz.refund_is_m); never a holder of Purchase, Flight
--      or Visa in the Deal's company (membership test of public.deal_dues,
--      20261205000230:196-199).
--   2. New authz.hv_gate(uuid): null = the voucher may be sent; else, in this
--      order, not_approved, cancelled, payment_to_check, cheque_not_cleared,
--      balance_due (one call of authz.dues_compute; cheque statuses of
--      20261101000100:226-227).
--   3. New public.deal_hotel_vouchers(uuid): null unless hv_can_send or
--      Accounts of the company (read only). No amount anywhere. Each hotel row
--      also carries "sentAt" (lead note, 17 December 2026: the latest sent time
--      of the voucher's hotel_voucher message, null when never sent).
--   4. New public.deal_hotel_voucher_send(uuid, uuid[], uuid): queues the
--      hotel_voucher message of each ready voucher (event key
--      voucher:<evidence id>, D11), all or nothing, after the Deal's finance
--      head is locked and the gate is open.
--   5. public.purchase_voucher_mark_ready(uuid, uuid): replaces
--      20261205000120_customer_message_commands.sql:189-222 (the only
--      definition). Changed lines marked "B6 (20261221000300)": with the
--      switch sales_sends_voucher On the message is not queued and the audit
--      gains "sentBy": "sales"; with the switch Off, a file that is already
--      ready and has no customer_messages row for its event key is queued now
--      (drain rule of contract section 4; outcome 'updated') instead of
--      returning 'existing'.
--
--   6. Integration (lead, 17 December 2026; lines marked "B6 integration"):
--      a. New authz.hv_held_for_sales(uuid): true when the file's
--         messages.voucher_ready audit row says "sentBy": "sales" (marked
--         ready while the switch was On). The drain rule of
--         purchase_voucher_mark_ready now also needs it, so with the switch
--         Off a file marked ready while the hotel_voucher message switch was
--         Off (no message row, today's 'existing') is never queued late:
--         today's behaviour stays byte for byte with every new switch Off.
--      b. New public.task_vouchers_held_for_sales(uuid): the task's ready,
--         stored vouchers marked while On and never queued (the evidence ids
--         the Purchase panel offers "Send to customer" for with the switch
--         Off); [] for anyone who may not work the task.
--      c. New public.deal_hotel_voucher_authorize_download(uuid): may the
--         caller open the ready voucher file of a hotel task of the Deal
--         (authz.hv_can_send, switch On)? Audit messages.voucher_file_opened
--         {dealId, taskId, evidenceId}; the route signs a 60 s URL.
--
-- Deviation from contract 6.8 step 5 (reported to the lead): the queue rows
-- are written with requested_by and request_id null (not auth.uid() and the
-- request id): customer_messages allows them only on a resend
-- (20261205000110:181-182, (resend_of is null) = (requested_by is null) and
-- = (request_id is null)). The audit row names the sender.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input (hints requestId,
-- evidenceIds); 55000 feature_off; 55000 not_ready (hint = the gate code, or
-- file); PT409 request_conflict (same request id, another person or other
-- files). purchase_voucher_mark_ready: unchanged.
-- Review fixes (review-batch6-db.md, 17 December 2026) of the send:
--   minor 2: queued counts only rows inserted as queued; the result adds
--     skipped and stopped counts and, when nothing is queued, the reasons
--     not_deliverable (rows inserted but none can go out) and failed (the
--     queue raised) besides message_off and already_sent;
--   minor 3: only the newest ready file of an open hotel task is accepted;
--   minor 4: p_request_id replays the first result through
--     authz.finance_replay / finance_remember (command
--     'deal_hotel_voucher_send'); a replay writes no second audit row.
-- Audit: messages.voucher_sent_by_sales, entity deal: {dealId, evidenceIds,
-- queued}; messages.voucher_ready as before, plus "sentBy": "sales" (On) or
-- "drained": true (Off, file queued late). Never an amount.
-- Lock order: the Deal's finance head (authz.finance_lock_deal) first, then
-- reads only; no task or evidence row lock in the send.
--
-- Rollback (forward-only): switch sales_sends_voucher Off (files marked ready
-- while On are queued by the drain rule when Purchase presses again); a NEW
-- migration restoring 20261205000120:189-222 and revoking the new functions.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Who may send, and the gate
-- ===========================================================================

create function authz.hv_can_send(p_deal uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false) and exists (
    select 1 from public.deals d
    where d.id = p_deal
      and ((coalesce(authz.is_owner_or_assignee(d.id), false) and coalesce(authz.finance_claim_sales_ok(d.id), false))
           or coalesce(authz.refund_is_m(d.id), false))
      and not exists (select 1 from public.memberships m
                      where m.user_id = (select auth.uid()) and m.legal_entity_id = d.legal_entity_id
                        and m.role_code in ('purchase', 'flight', 'visa') and m.status = 'active'))
$$;
comment on function authz.hv_can_send(uuid) is
  'Issues batch 6 (20261221000300): the caller may send the Deal''s hotel vouchers (Sales owner with the money-card right, or the branch Manager; never Purchase, Flight or Visa). No grant.';

create function authz.hv_gate(p_deal uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  r record;
begin
  select * into v_deal from public.deals d where d.id = p_deal;
  if v_deal.id is null then
    return 'not_approved';
  end if;
  select * into r
  from authz.dues_compute(array[]::uuid[], array[]::uuid[], array[]::uuid[], v_deal.is_synthetic, v_deal.id, true) x
  limit 1;
  -- basis 'cancelled' (approved cancellation settlement, 20261204000320) reads as cancelled, not as not approved.
  if r.deal_id is null or r.basis is null or r.basis not in ('approved', 'cancelled') or coalesce(r.newer_pending, false) then
    return 'not_approved';
  end if;
  if r.basis = 'cancelled' or r.cancellation is not null then
    return 'cancelled';
  end if;
  if coalesce(r.reported, 0) > 0 or coalesce(r.awaiting, 0) > 0 then
    return 'payment_to_check';
  end if;
  if exists (select 1 from public.customer_receipts c
             where c.deal_id = v_deal.id and c.mode = 'cheque' and c.status in ('recorded', 'verified', 'pending_clearance')) then
    return 'cheque_not_cleared';
  end if;
  if coalesce(r.balance, 0) > 0 then
    return 'balance_due';
  end if;
  return null;
end;
$$;
comment on function authz.hv_gate(uuid) is
  'Issues batch 6 (20261221000300): null when the Deal is approved, fully paid and checked; else the first reason code (contract 6.8). Codes only, never an amount. No grant.';

-- ===========================================================================
-- 2. Read: the Deal's hotel vouchers
-- ===========================================================================

create function public.deal_hotel_vouchers(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_send boolean;
  v_accounts boolean;
begin
  if p_deal_id is null or not coalesce(authz.session_ok(), false) then
    return null;
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null then
    return null;
  end if;
  v_send := authz.hv_can_send(v_deal.id);
  v_accounts := v_deal.legal_entity_id = any (coalesce(authz.acct_a_entities(), array[]::uuid[]));
  if not (v_send or v_accounts) then
    return null;
  end if;
  return jsonb_build_object(
    'switchOn', authz.hv_on(),
    'canSend', v_send,
    'gate', authz.hv_gate(v_deal.id),
    'hotels', coalesce((
      select jsonb_agg(jsonb_build_object(
          'taskId', t.id,
          'itemNo', coalesce(i.item_no, 0),
          'hotelName', coalesce(nullif(f.facts ->> 'hotelName', ''), v.hotel_name, ''),
          'checkIn', to_char(coalesce(case when (f.facts ->> 'checkIn') ~ '^\d{4}-\d{2}-\d{2}$' then (f.facts ->> 'checkIn')::date end,
                                      v.check_in), 'YYYY-MM-DD'),
          'checkOut', to_char(coalesce(case when (f.facts ->> 'checkOut') ~ '^\d{4}-\d{2}-\d{2}$' then (f.facts ->> 'checkOut')::date end,
                                       v.check_out), 'YYYY-MM-DD'),
          'taskStatus', t.status,
          'voucher', case when e.id is not null then jsonb_build_object('evidenceId', e.id, 'fileName', e.file_name,
            'readyAt', e.customer_ready_at, 'readyByName', sp.display_name) end,
          'message', case when e.id is not null then jsonb_build_object(
            'email', authz.cmsg_send_state(v_deal.id, v_deal.legal_entity_id, 'hotel_voucher', 'email', 'voucher:' || e.id::text),
            'whatsapp', authz.cmsg_send_state(v_deal.id, v_deal.legal_entity_id, 'hotel_voucher', 'whatsapp', 'voucher:' || e.id::text)) end,
          -- Lead note (17 December 2026): the latest sent time of the voucher's message, null when never sent.
          'sentAt', case when e.id is not null then (
            select max(m.sent_at) from public.customer_messages m
            where m.deal_id = v_deal.id and m.message_type = 'hotel_voucher'
              and (m.event_key = 'voucher:' || e.id::text or m.event_key like 'voucher:' || e.id::text || ':r%')) end)
        order by coalesce(i.item_no, 0), t.created_at, t.id)
      from public.fulfilment_tasks t
      join public.booking_versions v on v.id = t.booking_version_id
      left join public.service_items i on i.id = t.service_item_id
      left join public.service_item_facts f on f.service_item_id = t.service_item_id and f.booking_version_id = t.booking_version_id
      left join lateral (
        select x.id, x.file_name, x.customer_ready_at, x.customer_ready_by
        from public.purchase_evidence x
        where x.task_id = t.id and x.kind = 'customer_voucher' and x.status = 'stored' and x.customer_ready_at is not null
        order by x.customer_ready_at desc, x.id desc limit 1
      ) e on true
      left join public.staff_profiles sp on sp.user_id = e.customer_ready_by
      where t.deal_id = v_deal.id and t.service_purpose = 'hotel' and t.closed_state is null), '[]'::jsonb));
end;
$$;
comment on function public.deal_hotel_vouchers(uuid) is
  'Issues batch 6 (20261221000300): the Deal''s hotel tasks, their ready voucher file and its message state (contract 6.8). Null unless authz.hv_can_send or Accounts of the company. No amount.';

-- ===========================================================================
-- 3. Command: Sales sends the ready vouchers
-- ===========================================================================

create function public.deal_hotel_voucher_send(p_deal_id uuid, p_evidence_ids uuid[], p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_gate text;
  v_ev record;
  v_n integer;
  v_queued integer := 0;
  v_skipped integer := 0;
  v_stopped integer := 0;
  v_failed integer := 0;
  v_before uuid[];
  v_payload jsonb;
  v_result jsonb;
begin
  if p_deal_id is null or not authz.hv_can_send(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_evidence_ids is null or cardinality(p_evidence_ids) not between 1 and 20
     or array_position(p_evidence_ids, null) is not null
     or (select count(distinct x) from unnest(p_evidence_ids) x) <> cardinality(p_evidence_ids) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'evidenceIds';
  end if;
  if not authz.hv_on() then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  -- A receipt reversal cannot interleave with the gate.
  v_deal := authz.finance_lock_deal(p_deal_id);
  -- Review minor 4 (17 December 2026): a repeat with the same request id
  -- replays the first result (same outcome and counts) and writes nothing.
  v_payload := jsonb_build_object('dealId', v_deal.id,
    'evidenceIds', (select jsonb_agg(x order by x) from unnest(p_evidence_ids) x));
  v_result := authz.finance_replay(v_deal.legal_entity_id, p_request_id, 'deal_hotel_voucher_send', v_payload);
  if v_result is not null then
    return (v_result - 'firstOutcome') || jsonb_build_object('outcome', v_result->'firstOutcome');
  end if;
  v_gate := authz.hv_gate(v_deal.id);
  if v_gate is not null then
    raise exception 'not_ready' using errcode = '55000', hint = v_gate;
  end if;
  -- All or nothing: every file is a ready, stored voucher of a confirmed hotel task of this Deal.
  -- Review minor 3 (17 December 2026): and the file the read offers: the
  -- newest ready file of an open hotel task (same order as deal_hotel_vouchers).
  if exists (select 1 from unnest(p_evidence_ids) x(id)
             where not exists (select 1 from public.purchase_evidence e
                               join public.fulfilment_tasks t on t.id = e.task_id
                               where e.id = x.id and t.deal_id = v_deal.id and e.kind = 'customer_voucher'
                                 and e.status = 'stored' and e.customer_ready_at is not null
                                 and t.status in ('supplier_confirmed', 'completed')
                                 and t.service_purpose = 'hotel' and t.closed_state is null
                                 and not exists (select 1 from public.purchase_evidence n
                                                 where n.task_id = e.task_id and n.kind = 'customer_voucher'
                                                   and n.status = 'stored' and n.customer_ready_at is not null
                                                   and (n.customer_ready_at, n.id) > (e.customer_ready_at, e.id)))) then
    raise exception 'not_ready' using errcode = '55000', hint = 'file';
  end if;
  for v_ev in
    select e.id, e.task_id from public.purchase_evidence e
    where e.id = any (p_evidence_ids) order by e.customer_ready_at, e.id
  loop
    -- The staff step never fails on a queue error (plan C12). A file already
    -- queued under its event key is not queued twice (D11).
    v_before := array(select m.id from public.customer_messages m
                      where m.deal_id = v_deal.id and m.message_type = 'hotel_voucher' and m.event_key = 'voucher:' || v_ev.id::text);
    begin
      v_n := authz.cmsg_enqueue_core(v_deal.id, 'hotel_voucher', 'voucher:' || v_ev.id::text, authz.cmsg_hotel_params(v_ev.task_id),
        jsonb_build_object('source', 'purchase_evidence', 'id', v_ev.id), null, 'cmsg_hotel_voucher_sales', null, null, null);
    exception when others then
      perform authz.cmsg_note_failure('hotel_voucher', sqlstate);
      v_failed := v_failed + 1;
      v_n := 0;
    end;
    -- Review minor 2 (17 December 2026): only rows really queued count as
    -- queued; rows inserted as skipped (no address) or stopped (opted out)
    -- are counted apart.
    if coalesce(v_n, 0) > 0 then
      select v_queued + count(*) filter (where m.status = 'queued'),
             v_skipped + count(*) filter (where m.status = 'skipped'),
             v_stopped + count(*) filter (where m.status = 'stopped')
      into v_queued, v_skipped, v_stopped
      from public.customer_messages m
      where m.deal_id = v_deal.id and m.message_type = 'hotel_voucher' and m.event_key = 'voucher:' || v_ev.id::text
        and m.id <> all (v_before);
    end if;
  end loop;
  perform authz.write_audit('messages.voucher_sent_by_sales', v_deal.legal_entity_id, v_deal.branch_id, 'deal', v_deal.id, null,
    jsonb_build_object('dealId', v_deal.id,
      'evidenceIds', (select jsonb_agg(x order by x) from unnest(p_evidence_ids) x), 'queued', v_queued));
  v_result := jsonb_build_object(
    'outcome', case when v_queued > 0 then 'queued' else 'nothing_queued' end,
    'queued', v_queued,
    'skipped', v_skipped,
    'stopped', v_stopped,
    'reason', case when v_queued > 0 then null
                   when v_skipped + v_stopped > 0 then 'not_deliverable'
                   when v_failed > 0 then 'failed'
                   when not authz.cmsg_switch_on(v_deal.legal_entity_id, 'hotel_voucher', 'email')
                        and not authz.cmsg_switch_on(v_deal.legal_entity_id, 'hotel_voucher', 'whatsapp') then 'message_off'
                   else 'already_sent' end);
  perform authz.finance_remember(v_deal.legal_entity_id, p_request_id, 'deal_hotel_voucher_send', v_payload,
    v_result || jsonb_build_object('firstOutcome', v_result->'outcome'));
  return v_result;
end;
$$;
comment on function public.deal_hotel_voucher_send(uuid, uuid[], uuid) is
  'Issues batch 6 (20261221000300): queues the hotel_voucher message of each ready voucher of the Deal (contract 6.8). Sales owner or branch Manager, switch sales_sends_voucher On, Deal approved, fully paid and checked.';

-- ===========================================================================
-- B6 integration: the "marked ready while On" marker (append-only audit row)
-- ===========================================================================

create function authz.hv_held_for_sales(p_evidence uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  -- audit_events_task_history_idx (20261125000100) covers target_type purchase_evidence.
  select exists (select 1 from public.audit_events a
                 where a.target_type = 'purchase_evidence' and a.target_id = p_evidence
                   and a.action = 'messages.voucher_ready' and a.details->>'sentBy' = 'sales');
$$;
comment on function authz.hv_held_for_sales(uuid) is
  'Issues batch 6 (20261221000300, integration): was this voucher marked ready while sales_sends_voucher was On (audit sentBy sales)? No grant.';

-- ===========================================================================
-- 4. Purchase "Ready for customer" (replaces 20261205000120:189-222)
-- ===========================================================================

-- A5: the task's Purchase assignee marks a stored voucher "ready for customer"
-- (once); queues hotel_voucher. B6: with sales_sends_voucher On, Sales sends it.
create or replace function public.purchase_voucher_mark_ready(p_evidence_id uuid, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_ev public.purchase_evidence%rowtype;
  v_sales boolean := authz.hv_on();  -- B6 (20261221000300)
  v_n integer;  -- B6 (20261221000300, review minor 9)
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  select * into v_task from public.fulfilment_tasks t
  where t.id = (select e.task_id from public.purchase_evidence e where e.id = p_evidence_id) for update;
  select * into v_ev from public.purchase_evidence e where e.id = p_evidence_id for update;
  if v_ev.id is null or v_task.id is null or not authz.can_work_purchase_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_ev.customer_ready_at is not null then
    -- B6 (20261221000300): drain rule. Switch Off and no message row for the
    -- file's event key (marked ready while On, never sent): queue it now.
    if not v_sales and v_ev.kind = 'customer_voucher' and v_ev.status = 'stored'  -- B6 (20261221000300)
       and authz.hv_held_for_sales(v_ev.id)  -- B6 integration: only files marked ready while the switch was On
       and not exists (select 1 from public.customer_messages m  -- B6 (20261221000300)
                       where m.deal_id = v_task.deal_id and m.message_type = 'hotel_voucher'  -- B6 (20261221000300)
                         and m.event_key = 'voucher:' || v_ev.id::text) then  -- B6 (20261221000300)
      v_n := authz.cmsg_enqueue(v_task.deal_id, 'hotel_voucher', 'voucher:' || v_ev.id::text, authz.cmsg_hotel_params(v_task.id),  -- B6 (20261221000300)
        jsonb_build_object('source', 'purchase_evidence', 'id', v_ev.id));  -- B6 (20261221000300)
      -- Review minor 9: no audit row when nothing was inserted (message switch Off: the next press drains again).
      if coalesce(v_n, 0) > 0 then  -- B6 (20261221000300, review minor 9)
        perform authz.write_audit('messages.voucher_ready', v_task.legal_entity_id, v_task.branch_id, 'purchase_evidence', v_ev.id,  -- B6 (20261221000300)
          null, jsonb_build_object('taskId', v_task.id, 'evidenceId', v_ev.id, 'drained', true));  -- B6 (20261221000300)
      end if;  -- B6 (20261221000300, review minor 9)
      return jsonb_build_object('outcome', 'updated', 'evidenceId', v_ev.id, 'readyAt', v_ev.customer_ready_at);  -- B6 (20261221000300)
    end if;  -- B6 (20261221000300)
    return jsonb_build_object('outcome', 'existing', 'evidenceId', v_ev.id, 'readyAt', v_ev.customer_ready_at);
  end if;
  if v_ev.kind <> 'customer_voucher' or v_ev.status <> 'stored' then
    raise exception 'not_ready' using errcode = '55000', hint = 'file';
  end if;
  if v_task.status <> 'supplier_confirmed' then
    raise exception 'not_ready' using errcode = '55000', hint = 'not_confirmed';
  end if;
  update public.purchase_evidence e set customer_ready_at = now(), customer_ready_by = (select auth.uid()), updated_at = now()
  where e.id = v_ev.id;
  if not v_sales then  -- B6 (20261221000300): with the switch On, Sales sends it (deal_hotel_voucher_send).
    perform authz.cmsg_enqueue(v_task.deal_id, 'hotel_voucher', 'voucher:' || v_ev.id::text, authz.cmsg_hotel_params(v_task.id),
      jsonb_build_object('source', 'purchase_evidence', 'id', v_ev.id));
  end if;  -- B6 (20261221000300)
  perform authz.write_audit('messages.voucher_ready', v_task.legal_entity_id, v_task.branch_id, 'purchase_evidence', v_ev.id, null,
    jsonb_build_object('taskId', v_task.id, 'evidenceId', v_ev.id)
    || case when v_sales then jsonb_build_object('sentBy', 'sales') else '{}'::jsonb end);  -- B6 (20261221000300)
  return jsonb_build_object('outcome', 'created', 'evidenceId', v_ev.id, 'readyAt', now());
end;
$$;

-- ===========================================================================
-- B6 integration: held vouchers of a task, and the Deal voucher file download
-- ===========================================================================

-- The task's ready, stored vouchers marked while the switch was On and never
-- queued (no customer_messages row for the event key). [] unless the caller
-- may work the task. Ids only: no file name, address or amount.
create function public.task_vouchers_held_for_sales(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  if v_task.id is null or not authz.can_work_purchase_task(v_task.id) then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(e.id order by e.customer_ready_at, e.id)
    from public.purchase_evidence e
    where e.task_id = v_task.id and e.kind = 'customer_voucher' and e.status = 'stored'
      and e.customer_ready_at is not null
      and authz.hv_held_for_sales(e.id)
      and not exists (select 1 from public.customer_messages m
                      where m.deal_id = v_task.deal_id and m.message_type = 'hotel_voucher'
                        and m.event_key = 'voucher:' || e.id::text)), '[]'::jsonb);
end;
$$;
comment on function public.task_vouchers_held_for_sales(uuid) is
  'Issues batch 6 (20261221000300, integration): evidence ids of the task''s vouchers marked ready while sales_sends_voucher was On and never queued. [] unless the caller may work the task.';

-- May the caller open this voucher file from the Deal's hotel voucher card?
-- The Deal's Sales owner / assignee or its branch Manager (authz.hv_can_send),
-- switch On, a ready, stored customer voucher of a hotel task of the Deal.
-- Every refusal reads as not_found to a signed-in caller. Audited.
create function public.deal_hotel_voucher_authorize_download(p_evidence_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.purchase_evidence%rowtype;
  v_task public.fulfilment_tasks%rowtype;
  v_deal public.deals%rowtype;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_ev from public.purchase_evidence e where e.id = p_evidence_id;
  select * into v_task from public.fulfilment_tasks t where t.id = v_ev.task_id;
  if v_ev.id is null or v_task.id is null or v_ev.kind <> 'customer_voucher' or v_ev.status <> 'stored'
     or v_ev.customer_ready_at is null or v_task.service_purpose <> 'hotel' or v_task.closed_state is not null
     or not authz.hv_on() or not authz.hv_can_send(v_task.deal_id) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select * into v_deal from public.deals d where d.id = v_task.deal_id;
  perform authz.write_audit('messages.voucher_file_opened', v_deal.legal_entity_id, v_deal.branch_id, 'purchase_evidence', v_ev.id, null,
    jsonb_build_object('dealId', v_deal.id, 'taskId', v_task.id, 'evidenceId', v_ev.id));
  return jsonb_build_object('dealId', v_deal.id, 'objectPath', v_ev.object_path, 'fileName', v_ev.file_name, 'mime', v_ev.mime);
end;
$$;
comment on function public.deal_hotel_voucher_authorize_download(uuid) is
  'Issues batch 6 (20261221000300, integration): may the caller open this ready hotel voucher from the Deal (Sales owner or branch Manager, switch On)? Audit voucher_file_opened.';

-- ===========================================================================
-- 5. Privileges (purchase_voucher_mark_ready keeps its grants)
-- ===========================================================================

revoke all on function authz.hv_can_send(uuid), authz.hv_gate(uuid), authz.hv_held_for_sales(uuid)  -- B6 integration
from public, anon, authenticated, service_role;
revoke all on function public.deal_hotel_vouchers(uuid), public.deal_hotel_voucher_send(uuid, uuid[], uuid),
  public.task_vouchers_held_for_sales(uuid), public.deal_hotel_voucher_authorize_download(uuid)  -- B6 integration
from public, anon, authenticated, service_role;
grant execute on function public.deal_hotel_vouchers(uuid), public.deal_hotel_voucher_send(uuid, uuid[], uuid),
  public.task_vouchers_held_for_sales(uuid), public.deal_hotel_voucher_authorize_download(uuid)  -- B6 integration
to authenticated;

commit;
