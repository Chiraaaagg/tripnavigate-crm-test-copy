-- TripNavigate CRM - phase 0, track 2: a trip reminder never says the wrong number of days.
--
-- Plan: ai-first-crm-2026-12-30/phase-0-work-order.md, track 2 (audit finding S-08).
--
-- The fault: the day count is fixed when a reminder is queued, but quiet hours hold a reminder queued
-- from 21:00, and a retry that falls there, until 08:00 of the next day. "1 day to go" could arrive on
-- the travel day.
--
-- What changes:
--   1. customer_messages.skip_reason also allows 'too_late'.
--   2. authz.cmsg_reminder_day_ok(deal, event key, time): new, internal. True only when the key's day
--      count is right at that time in India AND the confirmed booking still starts on the key's date
--      (a trip that moved after the reminder was queued, or before staff send it again, is not
--      reminded of the old date). A key it cannot read is never right.
--   3. public.customer_message_claim (replaces 20261205000195:59, same signature): a trip reminder that
--      fails that check is marked skipped / too_late and is not sent. This covers held rows, retries
--      and "send again". An e-mail reminder that fails it while 'sending' with an expired lease becomes
--      'unknown' instead (alert and audit row, as WhatsApp already does): the worker may have sent it
--      and died before saving. Still right for the day, it is claimed again as before (Resend's
--      idempotency key stops a double). Everything else is unchanged.
--   4. authz.customer_trip_reminders (replaces 20261205000130:195, same signature): queues from 10:00 to
--      20:59 India time only. Its result gains "missed": after 20:59, confirmed trips that start in 1 or
--      3 days, with a trip reminder switch On and no reminder row. Counted only; nothing is sent late.
--      "missed" is a snapshot that every run from 21:00 repeats, and it also counts trips confirmed
--      after 21:00. Read one run of an evening; never add runs together.
--
-- No customer wording changes. Both bodies are the newest definitions; changed lines are marked
-- "P0 (20270103000200)". create or replace keeps owner and grants.
--
-- Needed in the same release: the web code must know 'too_late' (customer-messages contracts.ts, and
-- the view types and labels). Its answer schema lists the reasons, so without it a Deal's message card
-- fails to load once such a row exists. The generated types do not change (public signatures are the same).
--
-- Undo (forward-only): a NEW migration that restores the two older bodies named above. The extra skip
-- reason and the helper can stay; the reason must stay while a 'too_late' row exists. Do not go back to
-- an older deployment that does not know 'too_late' while such a row exists: the message card of its
-- Deal would not load.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Skip reason
-- ===========================================================================

alter table public.customer_messages
  drop constraint customer_messages_skip_reason_check,
  add constraint customer_messages_skip_reason_check
    check (skip_reason in ('test_deal', 'not_in_pilot', 'no_contact', 'channel_off_on_deal', 'opted_out',
                           'trip_cancelled', 'change_in_progress', 'template_not_approved', 'file_missing',
                           'switched_off',
                           'too_late'));  -- P0 (20270103000200)

-- ===========================================================================
-- 2. Is this reminder right on this day?
-- ===========================================================================

-- Event keys: d3:<trip start> or d1:<trip start>, with :r<n> added per "send again". The dates are
-- compared as text, so an unreadable key gives false and never an error that would stop the queue.
create function authz.cmsg_reminder_day_ok(p_deal uuid, p_event_key text, p_at timestamptz) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    p_event_key ~ '^d[13]:[0-9]{4}-[0-9]{2}-[0-9]{2}(:r[0-9]+)*$'
    and substr(p_event_key, 4, 10) = to_char(
      (p_at at time zone 'Asia/Kolkata') + case substr(p_event_key, 2, 1) when '3' then interval '3 days' else interval '1 day' end,
      'YYYY-MM-DD')
    and exists (select 1 from public.booking_versions v
                where v.deal_id = p_deal and v.status = 'confirmed'
                  and to_char(v.trip_start, 'YYYY-MM-DD') = substr(p_event_key, 4, 10)), false)
$$;
revoke all on function authz.cmsg_reminder_day_ok(uuid, text, timestamptz) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. Claim (base: 20261205000195)
-- ===========================================================================

create or replace function public.customer_message_claim(p_worker text, p_limit integer, p_lease_seconds integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_msg public.customer_messages%rowtype;
  v_reason text;
  v_file jsonb;
  c record;
  v_out jsonb := '[]'::jsonb;
begin
  if p_worker is null or length(p_worker) not between 1 and 60 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'worker';
  end if;
  if p_limit is null or p_limit not between 1 and 100 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'limit';
  end if;
  if p_lease_seconds is null or p_lease_seconds not between 10 and 600 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'leaseSeconds';
  end if;
  for v_msg in
    select * from public.customer_messages m
    where m.status in ('queued', 'sending') and m.next_attempt_at <= now() and m.not_before <= now()
      and (m.status = 'queued' or m.lease_until < now())
    order by m.next_attempt_at, m.id
    limit p_limit
    for update skip locked
  loop
    -- Accounts phase 3 (20261205000195): a WhatsApp message whose lease ran out may have
    -- reached the customer (the worker died after sending): unknown, never sent
    -- again by itself (alert; staff check and may Send again). An e-mail is
    -- claimed again: Resend's idempotency key (the message id) stops a double.
    -- P0 (20270103000200): the same for an e-mail trip reminder that is no longer right for the day: it
    -- is not claimed again, and "skipped" would be untrue, because the worker may have sent it.
    if v_msg.status = 'sending'
       and (v_msg.channel = 'whatsapp'
            or (v_msg.message_type = 'trip_reminder'
                and not authz.cmsg_reminder_day_ok(v_msg.deal_id, v_msg.event_key, now() + make_interval(secs => p_lease_seconds)))) then
      update public.customer_messages m
      set status = 'unknown', failed_at = now(), last_error_code = 'unknown_outcome', lease_owner = null, lease_until = null
      where m.id = v_msg.id;
      perform authz.cmsg_alert_failed(v_msg.id);
      perform authz.write_system_audit('messages.failed', v_msg.legal_entity_id, v_msg.branch_id, 'customer_message', v_msg.id,
        'customer_message_dispatch', jsonb_build_object('messageId', v_msg.id, 'type', v_msg.message_type,
          'channel', v_msg.channel, 'dealId', v_msg.deal_id, 'errorCode', 'unknown_outcome'));
      continue;
    end if;
    -- A lease that ran out after the last allowed attempt: failed.
    if v_msg.status = 'sending' and v_msg.attempts >= 4 then
      update public.customer_messages m set status = 'failed', failed_at = now(), last_error_code = 'expired',
        lease_owner = null, lease_until = null where m.id = v_msg.id;
      perform authz.cmsg_alert_failed(v_msg.id);
      continue;
    end if;
    -- A switch turned Off after queueing wins: the message is not sent.
    v_reason := case when not authz.cmsg_switch_on(v_msg.legal_entity_id, v_msg.message_type, v_msg.channel) then 'switched_off'
                     else authz.cmsg_skip_reason(v_msg.deal_id, v_msg.message_type, v_msg.channel) end;
    v_file := null;
    if v_reason is null and v_msg.attachment is not null then
      v_file := authz.cmsg_attachment_file(v_msg.attachment);
      if v_file is null then
        v_reason := 'file_missing';
      end if;
    end if;
    -- P0 (20270103000200): a trip reminder leaves only on its own day. The day is read at the end of the
    -- lease, so a reminder claimed just before midnight cannot arrive on the next day.
    if v_reason is null and v_msg.message_type = 'trip_reminder'
       and not authz.cmsg_reminder_day_ok(v_msg.deal_id, v_msg.event_key, now() + make_interval(secs => p_lease_seconds)) then
      v_reason := 'too_late';
    end if;
    if v_reason is not null then
      update public.customer_messages m
      set status = case when v_reason = 'opted_out' then 'stopped' else 'skipped' end, skip_reason = v_reason,
          lease_owner = null, lease_until = null
      where m.id = v_msg.id;
      continue;
    end if;
    select * into c from authz.cmsg_contact(v_msg.deal_id);
    update public.customer_messages m
    set status = 'sending', attempts = least(m.attempts + 1, 4), lease_owner = p_worker,
        lease_until = now() + make_interval(secs => p_lease_seconds),
        to_masked = case m.channel when 'email' then authz.cmsg_mask_email(c.email) else authz.cmsg_mask_mobile(c.mobile) end
    where m.id = v_msg.id;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'id', v_msg.id, 'channel', v_msg.channel, 'type', v_msg.message_type, 'language', v_msg.language,
      'templateCode', v_msg.template_code, 'params', v_msg.params, 'attachment', v_file, 'dealId', v_msg.deal_id,
      'to', case v_msg.channel when 'email' then c.email else c.mobile end,
      'replyTo', case v_msg.channel when 'email' then authz.cmsg_reply_to(v_msg.deal_id) end));
  end loop;
  return v_out;
end;
$$;

-- ===========================================================================
-- 4. Timer task (base: 20261205000130)
-- ===========================================================================

-- Trip reminders 3 days and 1 day before the trip starts, from 10:00 to 20:59 India time.
create or replace function authz.customer_trip_reminders() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_today date := authz.finance_today();
  r record;
  v_queued integer := 0;
  v_time time := (now() at time zone 'Asia/Kolkata')::time;  -- P0 (20270103000200)
  v_missed integer := 0;                                     -- P0 (20270103000200)
begin
  if v_time < time '10:00' then                              -- P0 (20270103000200): was the expression above
    return jsonb_build_object('beforeTen', 1, 'rows', 0, 'missed', 0);  -- P0 (20270103000200): missed
  end if;
  -- P0 (20270103000200): from 21:00 (the start of the quiet hours, authz.cmsg_not_before) nothing is queued:
  -- it would be held until 08:00 of the next day, when the day count is wrong. Trips of today's two
  -- reminder days that have no reminder row are counted, never sent late.
  if v_time >= time '21:00' then
    select count(*) into v_missed
    from public.booking_versions v
    join public.deals d on d.id = v.deal_id
    where v.status = 'confirmed' and v.trip_start in (v_today + 1, v_today + 3)
      and exists (select 1 from public.customer_message_switches s
                  where s.legal_entity_id = d.legal_entity_id and s.message_type = 'trip_reminder' and s.enabled)
      and not exists (select 1 from public.customer_messages m
                      where m.deal_id = v.deal_id and m.message_type = 'trip_reminder'
                        and m.event_key = case when v.trip_start = v_today + 3 then 'd3:' else 'd1:' end || v.trip_start::text);
    return jsonb_build_object('beforeTen', 0, 'rows', 0, 'missed', v_missed);
  end if;
  for r in
    select v.deal_id, v.trip_start, (v.trip_start - v_today) as days_left, d.legal_entity_id
    from public.booking_versions v
    join public.deals d on d.id = v.deal_id
    where v.status = 'confirmed' and v.trip_start in (v_today + 1, v_today + 3)
      and (select count(*) from public.customer_message_switches s
           where s.legal_entity_id = d.legal_entity_id and s.message_type = 'trip_reminder' and s.enabled)
          > (select count(*) from public.customer_messages m
             where m.deal_id = v.deal_id and m.message_type = 'trip_reminder'
               and m.event_key = case when v.trip_start = v_today + 3 then 'd3:' else 'd1:' end || v.trip_start::text)
  loop
    v_queued := v_queued + authz.cmsg_enqueue(r.deal_id, 'trip_reminder',
      case when r.days_left = 3 then 'd3:' else 'd1:' end || r.trip_start::text,
      jsonb_build_object('daysLeft', r.days_left::text), null);
  end loop;
  return jsonb_build_object('beforeTen', 0, 'rows', v_queued, 'missed', 0);  -- P0 (20270103000200): missed
end;
$$;

commit;
