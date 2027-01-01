-- TripNavigate CRM - speed and debloat, January 2027: nightly clean-up of old Bitrix inbox rows.
--
-- Owner decision 1 (speed-2027-01-01/owner-answers.md): machine logs are cleaned, audit history never.
--
-- THIS MIGRATION DELETES NOTHING. The clean-up has its own setting,
-- integration_sync_schedule.inbox_retention_days: null = Off, and null is the default.
--
-- Why not simply "every ignored or processed row older than 30 days":
--   * deals.intake_inbox_id and crm_leads.intake_inbox_id point at the row that last changed the record
--     (foreign keys without an action, and required): such a delete is refused and would stop the run.
--   * An ignored row is the only trace of a Bitrix record the CRM turned down. Saving wider sync
--     settings, the entry stages or the "Leads without an owner" switch hands those rows back to the
--     sync; without the row the record would not be looked at again.
--   * The sync settings preview, the intake scope panel and the Lead link repair of a full check read
--     the newest row of a record.
-- So only SUPERSEDED rows go. A row is deleted only when all of this is true:
--   1. status processed or ignored (pending, processing, needs_review, failed, dead_letter always stay);
--   2. received, processed and last changed before the cut-off;
--   3. no Deal and no Lead points at it;
--   4. the same Bitrix record has a later row, whatever its status;
--   5. if it was turned down (any reason but stale_ignored), a later row of the same record was turned
--      down for the same reason, so the newest one per reason always stays;
--   6. it was not refused by an intake list (not_in_manifest): those rows are counted by list dates;
--   7. some row was processed since the cut-off. In a quiet spell nothing is deleted, so the
--      "last processed" time on the Bitrix screen never goes blank.
--
-- What a repeat of an old Bitrix event does after its row is gone: the unique key no longer matches, so
-- one new row is queued and the worker reads the record LIVE from Bitrix once. The event holds only an
-- id and a time, never content, so no old content comes back with it. The live record is then judged by
-- the rules of today, like any new event: unchanged and still allowed = stale_ignored, no audit row;
-- changed in Bitrix = the normal update; turned down = ignored again; its owner no longer linked, or the
-- record moved out of scope = a new needs_review row with its audit row, which staff see. Duplicate
-- detection is unchanged for every row that is still there.
--
-- What changes:
--   1. integration_sync_schedule.inbox_retention_days (null = Off, else 30 to 365).
--   2. authz.inbox_prune_rows(days): every old processed or ignored row with the reason it stays, or
--      null when it may go. Both the preview and the delete read it, so their numbers match.
--   3. authz.inbox_prune_preview(days default 30): read only, exact counts per status.
--   4. authz.prune_integration_inbox(batch, rounds, seconds): deletes in bounded rounds, starts no new
--      round after about 30 seconds, and writes one audit row integration.inbox_pruned, counts only, every
--      night it ran (also with 0), so the last good night can always be found.
--   5. authz.set_inbox_prune(days or null, approved count, reason): the only way to switch it; audited.
--      It refuses when the count is no longer the one the owner approved.
--   6. authz.prune_machine_logs calls 4 while the setting is On. Off: same answer as before. A failure
--      leaves one audit row integration.inbox_prune_failed with the error code only.
--
-- The rounds are not separate transactions: one nightly run is one transaction. They bound the work of a
-- single statement and the run time; the rows are released together when the run ends. What the time
-- budget leaves over goes the next night.
--
-- Every function here is for the database owner only: no API role may call them.
--
-- To use (each live step needs the owner's approval):
--   select authz.inbox_prune_preview(30);
--   select authz.set_inbox_prune(30, <the approved wouldDelete>, '<who approved, and when>');
-- The next nightly run deletes these rows, and any that pass the kept time before it runs. Later nights
-- delete more rows by the same rule, as they pass the kept time.
-- To undo: select authz.set_inbox_prune(null, null, '<reason>'); the next night deletes nothing. Rows already
-- deleted come back only from a Supabase backup (kept 7 days). The column and functions can stay.
--
-- Generated types: integration_sync_schedule gains one nullable column (the lead regenerates them).
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '5s';

-- ===========================================================================
-- 1. The setting (Off)
-- ===========================================================================

alter table public.integration_sync_schedule
  add column inbox_retention_days integer
    constraint integration_sync_schedule_inbox_retention_check check (inbox_retention_days between 30 and 365);

comment on column public.integration_sync_schedule.inbox_retention_days is
  'Days the nightly clean-up keeps superseded integration_inbox rows; null = Off. Changed only by authz.set_inbox_prune.';

-- ===========================================================================
-- 2. Which rows may go (the one rule for the preview and the delete)
-- ===========================================================================

-- One row per processed or ignored inbox row received before the cut-off. keep_reason null = may be deleted.
create function authz.inbox_prune_rows(p_days integer)
returns table (inbox_id uuid, row_status text, received timestamptz, keep_reason text)
language sql stable security definer set search_path = '' as $$
  with cut as (
    select now() - make_interval(days => p_days) as off_at
  ), quiet as (
    select not exists (select 1 from public.integration_inbox p, cut where p.processed_at >= cut.off_at) as yes
  )
  select i.id, i.status, i.received_at,
    case
      when quiet.yes then 'sync_quiet'
      when i.updated_at >= cut.off_at or coalesce(i.processed_at, i.updated_at) >= cut.off_at then 'changed_since'
      when exists (select 1 from public.deals d where d.intake_inbox_id = i.id) then 'used_by_deal'
      when exists (select 1 from public.crm_leads l where l.intake_inbox_id = i.id) then 'used_by_lead'
      when i.reason_code = 'not_in_manifest' then 'refused_by_list'
      when not exists (
        select 1 from public.integration_inbox n
        where n.portal_member_id = i.portal_member_id and n.source_object = i.source_object
          and n.source_deal_id = i.source_deal_id and n.received_at > i.received_at) then 'newest_of_record'
      when i.status = 'ignored' and i.reason_code is distinct from 'stale_ignored' and not exists (
        select 1 from public.integration_inbox n
        where n.portal_member_id = i.portal_member_id and n.source_object = i.source_object
          and n.source_deal_id = i.source_deal_id and n.received_at > i.received_at
          and n.status = 'ignored' and n.reason_code is not distinct from i.reason_code) then 'newest_of_reason'
    end
  from public.integration_inbox i cross join cut cross join quiet
  where i.status in ('processed', 'ignored') and i.received_at < cut.off_at
$$;

revoke all on function authz.inbox_prune_rows(integer) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. Preview (read only)
-- ===========================================================================

-- byStatus: every status with all rows, rows older than the cut-off, and rows the clean-up would delete.
-- keptBecause: the old processed and ignored rows that stay, per reason.
create function authz.inbox_prune_preview(p_days integer default 30) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_by_status jsonb;
  v_kept jsonb;
  v_delete integer;
  v_total integer;
begin
  if p_days is null or p_days not between 30 and 365 then
    raise exception 'days must be 30 to 365' using errcode = '22023';
  end if;

  select jsonb_object_agg(s.status, jsonb_build_object(
      'total', coalesce(t.total, 0), 'old', coalesce(t.old, 0), 'wouldDelete', coalesce(g.n, 0))),
    coalesce(sum(g.n), 0)::integer, coalesce(sum(t.total), 0)::integer
  into v_by_status, v_delete, v_total
  from unnest(array['pending', 'processing', 'processed', 'ignored', 'needs_review', 'failed', 'dead_letter']) s(status)
  left join (
    select i.status, count(*)::integer as total,
      (count(*) filter (where i.received_at < now() - make_interval(days => p_days)))::integer as old
    from public.integration_inbox i group by i.status) t on t.status = s.status
  left join (
    select r.row_status, count(*)::integer as n
    from authz.inbox_prune_rows(p_days) r where r.keep_reason is null group by r.row_status) g on g.row_status = s.status;

  select coalesce(jsonb_object_agg(k.keep_reason, k.n), '{}'::jsonb) into v_kept
  from (select r.keep_reason, count(*)::integer as n from authz.inbox_prune_rows(p_days) r
        where r.keep_reason is not null group by r.keep_reason) k;

  return jsonb_build_object(
    'days', p_days,
    'cutoff', now() - make_interval(days => p_days),
    'currentSetting', (select s.inbox_retention_days from public.integration_sync_schedule s where s.id),
    'total', v_total,
    'wouldDelete', v_delete,
    'byStatus', v_by_status,
    'keptBecause', v_kept);
end;
$$;

revoke all on function authz.inbox_prune_preview(integer) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. The clean-up
-- ===========================================================================

-- Called by authz.prune_machine_logs. Off, or no configuration to record against: deletes nothing.
-- p_seconds: no new round starts after this time. more: rows that may go are still there (round limit,
-- time budget, or rows another session held).
create function authz.prune_integration_inbox(p_batch integer default 5000, p_rounds integer default 10,
  p_seconds integer default 30) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_batch integer := least(greatest(coalesce(p_batch, 5000), 100), 10000);
  v_rounds integer := least(greatest(coalesce(p_rounds, 10), 1), 10);
  v_stop_at timestamptz := clock_timestamp() + make_interval(secs => least(greatest(coalesce(p_seconds, 30), 0), 60));
  v_days integer;
  v_config uuid;
  v_entity uuid;
  v_round integer := 0;
  v_p integer;
  v_i integer;
  v_processed integer := 0;
  v_ignored integer := 0;
  v_more boolean;
begin
  perform set_config('lock_timeout', '5s', true);

  select s.inbox_retention_days into v_days from public.integration_sync_schedule s where s.id;
  if v_days is null then
    return jsonb_build_object('status', 'off');
  end if;
  -- Every deletion is recorded, so without a configuration to record it against nothing is deleted.
  select c.id, c.pilot_legal_entity_id into v_config, v_entity from public.integration_intake_config c
  order by c.enabled desc, c.updated_at desc, c.id limit 1;
  if v_config is null then
    return jsonb_build_object('status', 'no_config');
  end if;

  loop
    -- A row the worker holds is skipped; the status is checked again on the locked row.
    with picked as materialized (
      select i.id from public.integration_inbox i
      join authz.inbox_prune_rows(v_days) r on r.inbox_id = i.id
      where r.keep_reason is null and i.status in ('processed', 'ignored')
      order by i.received_at, i.id
      limit v_batch
      for update of i skip locked
    ), gone as (
      delete from public.integration_inbox d using picked
      where d.id = picked.id and d.status in ('processed', 'ignored')
      returning d.status
    )
    select count(*) filter (where gone.status = 'processed'), count(*) filter (where gone.status = 'ignored')
    into v_p, v_i from gone;
    v_processed := v_processed + v_p;
    v_ignored := v_ignored + v_i;
    v_round := v_round + 1;
    exit when v_p + v_i < v_batch or v_round >= v_rounds or clock_timestamp() >= v_stop_at;
  end loop;
  -- Asked again instead of guessed: a short last round also happens when another session held rows.
  v_more := exists (select 1 from authz.inbox_prune_rows(v_days) r where r.keep_reason is null);

  perform authz.write_audit('integration.inbox_pruned', v_entity, null, 'integration_intake_config', v_config, null,
    jsonb_build_object('days', v_days, 'processed', v_processed, 'ignored', v_ignored, 'more', v_more));
  return jsonb_build_object('status', 'ok', 'days', v_days, 'processed', v_processed, 'ignored', v_ignored, 'more', v_more);
end;
$$;

revoke all on function authz.prune_integration_inbox(integer, integer, integer) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 5. The switch (pattern: authz.set_bitrix_sync_kick, 20261208000110)
-- ===========================================================================

-- p_days null = Off (p_expected is then not used). Deletes nothing itself: the next nightly run does.
-- p_expected is wouldDelete of the preview the owner approved; any other count now is refused, and the
-- new number goes back to the owner.
create function authz.set_inbox_prune(p_days integer, p_expected integer, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_from integer;
  v_would integer;
  v_config uuid;
  v_entity uuid;
begin
  if p_days is not null and p_days not between 30 and 365 then
    raise exception 'days must be 30 to 365, or null for Off' using errcode = '22023';
  end if;
  if p_days is not null and p_expected is null then
    raise exception 'the approved number of rows is required' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) not between 10 and 500 then
    raise exception 'reason must be 10 to 500 characters' using errcode = '22023';
  end if;
  select c.id, c.pilot_legal_entity_id into v_config, v_entity from public.integration_intake_config c
  order by c.enabled desc, c.updated_at desc, c.id limit 1;
  if v_config is null then
    raise exception 'no intake configuration to record the change against' using errcode = '55000';
  end if;
  select s.inbox_retention_days into v_from from public.integration_sync_schedule s where s.id for update;
  if not found then
    raise exception 'sync schedule row is missing' using errcode = '55000';
  end if;

  if p_days is not null then
    v_would := (authz.inbox_prune_preview(p_days) ->> 'wouldDelete')::integer;
    if v_would <> p_expected then
      raise exception 'the count is now %, not the approved %: show the owner the new preview', v_would, p_expected
        using errcode = '55000';
    end if;
  end if;
  update public.integration_sync_schedule s set inbox_retention_days = p_days, updated_at = now() where s.id;
  perform authz.write_audit('integration.inbox_prune_changed', v_entity, null, 'integration_intake_config', v_config,
    p_reason, jsonb_build_object('fromDays', v_from, 'toDays', p_days, 'wouldDelete', v_would));
  return jsonb_build_object('inboxRetentionDays', p_days, 'wouldDelete', v_would,
    'note', case when p_days is null then 'Off. The nightly run deletes no inbox rows.'
      else 'On. The next nightly run deletes these rows, and any that pass the kept time before it runs. Later nights delete more rows by the same rule, as they pass the kept time.' end);
end;
$$;

revoke all on function authz.set_inbox_prune(integer, integer, text) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 6. Nightly prune
-- ===========================================================================

-- Replaces 20261228000300_b1r2_passenger_settle.sql:355 (latest body; changed lines marked).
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
  v_inbox_days integer;  -- Inbox clean-up (20270101000300)
  v_inbox jsonb;         -- Inbox clean-up (20270101000300)
  v_answer jsonb;        -- Inbox clean-up (20270101000300)
begin
  perform set_config('lock_timeout', '5s', true);

  -- Phone search (20261211000200): the search count log keeps 90 days (its own rule, not the
  -- schedule's retention), so it is pruned before the policy is read, even without a schedule row.
  v_phone := authz.prune_phone_search_log(v_batch);

  -- B1R2 (20261228000300): one history row for a draft that holds images for long. Never stops the prune.
  begin
    perform authz.draft_passenger_images_sweep();
  exception when others then
    null;
  end;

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

  v_answer := jsonb_build_object(  -- Inbox clean-up (20270101000300): was "return"
    'status', 'ok',
    'retentionDays', v_days,
    'cutoff', v_cutoff,
    'workerRuns', v_runs,
    'dispatches', v_dispatches,
    'cronRuns', v_cron,
    'more', v_more,
    'phoneSearches', v_phone);  -- Phone search

  -- Inbox clean-up (20270101000300): only while its own setting is On; Off leaves the answer as it was.
  -- A failure here keeps the three prunes above and leaves one audit row with the code only.
  -- query_canceled is named because "others" leaves it out: a statement timeout would otherwise undo the
  -- whole night. Catching it is safe here: the timer fires once per statement and this is the last step, so
  -- only the audit row and the answer run without a limit. The time budget inside the step is the normal
  -- stop; this is for one round that hangs.
  select s.inbox_retention_days into v_inbox_days from public.integration_sync_schedule s where s.id;
  if v_inbox_days is not null then
    begin
      v_inbox := authz.prune_integration_inbox(v_batch, v_rounds);
    exception when query_canceled or others then
      v_inbox := jsonb_build_object('status', 'failed', 'code', sqlstate);
      raise warning 'inbox clean-up failed with %', sqlstate;
      begin
        perform authz.write_audit('integration.inbox_prune_failed', c.pilot_legal_entity_id, null, 'integration_intake_config', c.id,
          null, jsonb_build_object('code', v_inbox ->> 'code'))
        from (select x.id, x.pilot_legal_entity_id from public.integration_intake_config x
              order by x.enabled desc, x.updated_at desc, x.id limit 1) c;
      exception when others then
        raise warning 'the failed inbox clean-up could not be recorded: %', sqlstate;
      end;
    end;
    v_answer := v_answer || jsonb_build_object('inbox', v_inbox);
  end if;
  return v_answer;
end;
$$;

commit;
