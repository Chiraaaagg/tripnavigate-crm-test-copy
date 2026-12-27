-- TripNavigate CRM - Batch 1 release 2 (B1R2), file 2 of 6: the accepted passengers when a
-- draft that follows a confirmed booking version is submitted, applied or given up.
--
-- Contract: batch 1 release 2 (contract-release2.md), sections 4.1 to 4.8.
--
-- New (authz, no grant):
--   authz.draft_passengers_settle(uuid, text): 'applied' makes the draft's list the
--     accepted one (the accepted files of a renamed or removed passenger go, the files
--     attached in the draft stay); 'given_up' and 'deal_removed' put the passenger rows and
--     passport rows back from the images and remove the files attached in the draft.
--   authz.draft_passenger_images_sweep(): nightly; settles drafts of removed Deals and
--     writes one history row for a draft that has held images for more than 30 days.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R2 (20261228000300)"):
--   authz.booking_version_freeze(uuid, uuid): body copied from
--     20261205000630_change_apply.sql:64-109.
--   public.booking_discard_draft(uuid, integer): body copied from
--     20261119000300_b11_revision.sql:1158-1188.
--   authz.cr_discard_version(uuid): body copied from
--     20261205000620_change_request_commands.sql:193-215.
--   authz.remove_bitrix_deals(uuid[], text): body copied from
--     20261119000400_b11_won_only_intake.sql:111-151. Never waits for a draft and never
--     stops because of a restore.
--   authz.prune_machine_logs(integer, integer): body copied from
--     20261211000200_phone_search.sql:326-419. Both answers stay as they are.
--
-- A first draft never enters the settle. No refusal token is added. New hint of
-- not_ready (55000): 'passenger_restore' (another passenger row stands at the number of an
-- image; nothing is written). Lock order: draft, passenger rows in number order, passport
-- rows, file rows, image rows.
--
-- Rollback (forward-only): a NEW migration restoring the five bodies from the lines above,
-- once no image row and no open draft file exists.
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Settle (contract 4.1)
-- ===========================================================================

-- The caller holds the version's row lock; for 'deal_removed' the function takes it, without
-- waiting. 'applied' is called while the version is a draft, 'given_up' after it has left draft.
create function authz.draft_passengers_settle(p_version uuid, p_outcome text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_image authz.booking_draft_passenger_images%rowtype;
  v_file record;
  v_branch uuid;
  v_touched integer;
  v_added integer;
  v_changed integer;
  v_files integer := 0;
  v_kept integer := 0;
  v_gone integer := 0;
begin
  if p_outcome is null or p_outcome not in ('applied', 'given_up', 'deal_removed') then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select * into v_ver from public.booking_versions v where v.id = p_version;
  if v_ver.id is null or v_ver.service_type <> 'package' or v_ver.revises_version_id is null
     or not (exists (select 1 from authz.booking_draft_passenger_images m where m.booking_version_id = p_version)
             or exists (select 1 from public.traveller_id_proofs f
                        where f.draft_version_id = p_version and f.status <> 'removed')) then
    return jsonb_build_object('settled', false);
  end if;
  if p_outcome = 'deal_removed' then
    select * into v_ver from public.booking_versions v where v.id = p_version for update skip locked;
    if not found then
      return jsonb_build_object('settled', false, 'skipped', 'locked');
    end if;
  end if;
  select d.branch_id into v_branch from public.deals d where d.id = v_ver.deal_id;

  if p_outcome <> 'applied' then
    -- An ID upload that is being finished holds its passenger row and then its file: wait here,
    -- before any file is touched.
    perform 1 from public.deal_travellers t where t.deal_id = v_ver.deal_id order by t.seq for update;
  end if;
  select count(*) filter (where m.kind = 'touched'), count(*) filter (where m.kind = 'added'),
         count(*) filter (where m.name_changed)
  into v_touched, v_added, v_changed
  from authz.booking_draft_passenger_images m where m.booking_version_id = p_version;
  perform set_config('authz.passenger_draft', 'on:' || txid_current()::text, true);

  if p_outcome = 'applied' then
    -- The accepted files of a replaced or removed passenger go.
    for v_file in
      update public.traveller_id_proofs f
      set status = 'removed', removed_at = now(), removed_by = (select auth.uid()),
          removed_reason = case when exists (select 1 from public.deal_travellers t
                                             where t.deal_id = m.deal_id and t.seq = m.seq)
                                then 'traveller_changed' else 'traveller_removed' end
      from authz.booking_draft_passenger_images m
      where m.booking_version_id = p_version and m.kind = 'touched' and m.name_changed
        and f.traveller_id = m.traveller_id and f.draft_version_id is null and f.status <> 'removed'
      returning f.id, f.deal_id, f.legal_entity_id, f.removed_reason
    loop
      v_files := v_files + 1;
      perform authz.write_audit('booking.id_proof_detached', v_file.legal_entity_id, v_branch, 'traveller_id_proof', v_file.id,
        null, jsonb_build_object('dealId', v_file.deal_id, 'fileId', v_file.id, 'reason', v_file.removed_reason));
    end loop;
    -- The draft's files become ordinary files.
    update public.traveller_id_proofs f set draft_version_id = null
    where f.draft_version_id = p_version and f.status <> 'removed';
    get diagnostics v_kept = row_count;
    delete from authz.booking_draft_passenger_images m where m.booking_version_id = p_version;
    perform set_config('authz.passenger_draft', '', true);
    -- Counts only; no name and no value.
    perform authz.write_audit('booking.passenger_images_settled', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version',
      p_version, null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'outcome', p_outcome,
        'touched', v_touched, 'added', v_added, 'nameChanged', v_changed, 'acceptedFilesRemoved', v_files,
        'draftFilesKept', v_kept));
    return jsonb_build_object('settled', true, 'outcome', p_outcome);
  end if;

  -- Given up: the files attached in the draft go.
  for v_file in
    update public.traveller_id_proofs f
    set status = 'removed', removed_at = now(), removed_by = (select auth.uid()),
        removed_reason = case when exists (select 1 from authz.booking_draft_passenger_images m
                                           where m.booking_version_id = p_version and m.kind = 'added'
                                             and m.traveller_id = f.traveller_id)
                              then 'traveller_removed' else 'traveller_changed' end
    where f.draft_version_id = p_version and f.status <> 'removed'
    returning f.id, f.deal_id, f.legal_entity_id, f.removed_reason
  loop
    v_files := v_files + 1;
    perform authz.write_audit('booking.id_proof_detached', v_file.legal_entity_id, v_branch, 'traveller_id_proof', v_file.id,
      null, jsonb_build_object('dealId', v_file.deal_id, 'fileId', v_file.id, 'reason', v_file.removed_reason));
  end loop;
  -- The draft of a removed Deal stays a draft: its hash follows the rows also when it is frozen.
  if p_outcome = 'deal_removed' then
    perform set_config('tripnavigate.change_apply', p_version::text, true);
  end if;
  -- Each touched passenger comes back whole: ids, times and row version included.
  for v_image in
    select * from authz.booking_draft_passenger_images m
    where m.booking_version_id = p_version and m.kind = 'touched' order by m.seq
  loop
    if exists (select 1 from public.deal_travellers t
               where t.deal_id = v_image.deal_id and t.seq = v_image.seq and t.id <> v_image.traveller_id) then
      raise exception 'not_ready' using errcode = '55000', hint = 'passenger_restore';
    end if;
    delete from public.deal_travellers t where t.deal_id = v_image.deal_id and t.seq = v_image.seq;
    insert into public.deal_travellers (id, deal_id, legal_entity_id, seq, full_name, traveller_type, created_at, updated_at,
      age_years, special_needs, special_requests)
    select x.id, x.deal_id, x.legal_entity_id, x.seq, x.full_name, x.traveller_type, x.created_at, x.updated_at,
      x.age_years, x.special_needs, x.special_requests
    from jsonb_populate_record(null::public.deal_travellers, v_image.passenger) x;
    if v_image.passport is not null then
      insert into public.traveller_identities (traveller_id, deal_id, legal_entity_id, date_of_birth, nationality,
        passport_number, passport_expiry, row_version, updated_by, created_at, updated_at, date_of_marriage, phone, email,
        extra_phones)
      select x.traveller_id, x.deal_id, x.legal_entity_id, x.date_of_birth, x.nationality,
        x.passport_number, x.passport_expiry, x.row_version, x.updated_by, x.created_at, x.updated_at, x.date_of_marriage,
        x.phone, x.email, x.extra_phones
      from jsonb_populate_record(null::public.traveller_identities, v_image.passport) x;
    end if;
  end loop;
  -- The passengers the draft added go.
  delete from public.deal_travellers t
  where t.id in (select m.traveller_id from authz.booking_draft_passenger_images m
                 where m.booking_version_id = p_version and m.kind = 'added');
  get diagnostics v_gone = row_count;
  if p_outcome = 'deal_removed' then
    perform set_config('tripnavigate.change_apply', '', true);
  end if;
  delete from authz.booking_draft_passenger_images m where m.booking_version_id = p_version;
  perform set_config('authz.passenger_draft', '', true);
  -- Counts only; no name and no value.
  perform authz.write_audit('booking.passengers_restored', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version',
    p_version, null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'outcome', p_outcome,
      'restored', v_touched, 'addedRemoved', v_gone, 'draftFilesRemoved', v_files));
  return jsonb_build_object('settled', true, 'outcome', p_outcome);
end;
$$;
revoke all on function authz.draft_passengers_settle(uuid, text) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. The nightly step (contract 4.7)
-- ===========================================================================

-- Nothing is deleted because of its age: the history row asks a person to settle the draft.
create function authz.draft_passenger_images_sweep() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_row record;
  v_restored integer := 0;
  v_failed integer := 0;
  v_reported integer := 0;
  v_open integer;
begin
  for v_row in
    select v.id, v.legal_entity_id, v.branch_id
    from public.booking_versions v join public.deals d on d.id = v.deal_id
    where d.removed_at is not null
      and exists (select 1 from authz.booking_draft_passenger_images m where m.booking_version_id = v.id)
    order by v.id
  loop
    begin
      if (authz.draft_passengers_settle(v_row.id, 'deal_removed') ->> 'settled')::boolean then
        v_restored := v_restored + 1;
      end if;
    exception when others then
      v_failed := v_failed + 1;
      perform authz.write_audit('booking.passenger_restore_failed', v_row.legal_entity_id, v_row.branch_id, 'booking_version',
        v_row.id, null, jsonb_build_object('source', 'nightly', 'sqlState', sqlstate));
    end;
  end loop;
  for v_row in
    select v.id, v.legal_entity_id, v.branch_id, v.deal_id, v.version_no, g.images, g.oldest
    from (select m.booking_version_id, count(*)::integer as images, min(m.created_at) as oldest
          from authz.booking_draft_passenger_images m group by m.booking_version_id) g
    join public.booking_versions v on v.id = g.booking_version_id
    where g.oldest < now() - interval '30 days'
      and not exists (select 1 from public.audit_events a
                      where a.action = 'booking.passenger_images_old' and a.legal_entity_id = v.legal_entity_id
                        and a.target_id = v.id)
    order by v.id
  loop
    v_reported := v_reported + 1;
    perform authz.write_audit('booking.passenger_images_old', v_row.legal_entity_id, v_row.branch_id, 'booking_version',
      v_row.id, null, jsonb_build_object('dealId', v_row.deal_id, 'versionNo', v_row.version_no, 'images', v_row.images,
        'oldestDays', floor(extract(epoch from now() - v_row.oldest) / 86400)::integer));
  end loop;
  select count(distinct m.booking_version_id) into v_open from authz.booking_draft_passenger_images m;
  return jsonb_build_object('restored', v_restored, 'failed', v_failed, 'reported', v_reported, 'openVersions', v_open);
end;
$$;
revoke all on function authz.draft_passenger_images_sweep() from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. Fix submitted, change applied (contract 4.2)
-- ===========================================================================

-- Replaces 20261205000630_change_apply.sql:64 (latest body; changed lines marked).
create or replace function authz.booking_version_freeze(p_version uuid, p_base uuid) returns public.booking_versions
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_deal public.deals%rowtype;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version;
  select * into v_deal from public.deals d where d.id = v_ver.deal_id;
  -- B1R2 (20261228000300): a draft that revises a version becomes the accepted list; the files of
  -- replaced or removed passengers go and the draft's files stay.
  if v_ver.service_type = 'package' and v_ver.revises_version_id is not null then
    perform authz.draft_passengers_settle(v_ver.id, 'applied');
  end if;
  -- B1 (before the freeze: facts rows of a confirmed version are immutable).
  if v_ver.service_type = 'package' then
    -- Traveller snapshot (B1.1: with age and special needs).
    insert into public.booking_version_travellers (booking_version_id, legal_entity_id, seq, full_name, traveller_type,
      age_years, special_needs)
    select v_ver.id, v_ver.legal_entity_id, t.seq, t.full_name, t.traveller_type, t.age_years, t.special_needs
    from public.deal_travellers t where t.deal_id = v_ver.deal_id;
    -- B1.1: identity snapshot (restricted).
    insert into public.booking_version_traveller_identities (booking_version_id, legal_entity_id, seq, date_of_birth,
      nationality, passport_number, passport_expiry)
    select v_ver.id, v_ver.legal_entity_id, t.seq, x.date_of_birth, x.nationality, x.passport_number, x.passport_expiry
    from public.traveller_identities x join public.deal_travellers t on t.id = x.traveller_id
    where t.deal_id = v_ver.deal_id
      -- Review A1: identities the trip needs only (same set as the draft hash).
      and t.seq = any (authz.b11_identity_needed_seqs(v_ver.id));
  end if;
  -- B1.1 revision: the base is superseded first (one accepted version per Deal).
  if p_base is not null then
    perform set_config('tripnavigate.booking_supersede', p_base::text, true);
    update public.booking_versions b
    set status = 'superseded', superseded_by_version_id = v_ver.id, superseded_at = now(), updated_at = now()
    where b.id = p_base;
    perform set_config('tripnavigate.booking_supersede', '', true);
  end if;
  -- 7. Freeze.
  update public.booking_versions v
  set status = 'confirmed', confirmed_by = (select auth.uid()), confirmed_at = now(),
      -- B1.1 revision: the base's acceptance stands for format-only and internal-only changes.
      -- Accounts phase 3 (20261205000630): and for every change version (Q7: no customer re-acceptance).
      acceptance_from_version_id = case when v.change_request_id is not null then v.revises_version_id
                                        when v.revises_version_id is not null and v.change_class <> 'customer_material'
                                        then v.revises_version_id end,
      confirmed_deal_source_modified_at = v_deal.source_modified_at, updated_at = now()
  where v.id = v_ver.id
  returning * into v_ver;
  return v_ver;
end;
$$;

-- ===========================================================================
-- 4. Fix discarded (contract 4.3)
-- ===========================================================================

-- Replaces 20261119000300_b11_revision.sql:1158 (latest body; changed lines marked).
create or replace function public.booking_discard_draft(p_version_id uuid, p_expected_row_version integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version_id for update;
  perform authz.refuse_removed_deal(v_ver.deal_id);
  if v_ver.id is null or not authz.can_edit_booking_draft(v_ver.deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_ver.status = 'discarded' then
    return jsonb_build_object('outcome', 'existing');
  end if;
  if v_ver.status <> 'draft' then
    raise exception 'already_confirmed' using errcode = '55000';
  end if;
  if v_ver.revises_version_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'version';
  end if;
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);
  update public.booking_evidence e set status = 'removed', updated_at = now()
  where e.version_id = v_ver.id and e.status <> 'removed';
  update public.booking_versions v
  set status = 'discarded', discarded_at = now(), discarded_by = (select auth.uid()), updated_at = now(),
      updated_by = (select auth.uid())
  where v.id = v_ver.id;
  -- B1R2 (20261228000300): the accepted passengers, passport details and files are put back.
  perform authz.draft_passengers_settle(v_ver.id, 'given_up');
  perform authz.write_audit('booking.draft_discarded', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'baseVersionId', v_ver.revises_version_id));
  return jsonb_build_object('outcome', 'discarded');
end;
$$;

-- ===========================================================================
-- 5. Change withdrawn or not possible (contract 4.4)
-- ===========================================================================

-- Replaces 20261205000620_change_request_commands.sql:193 (latest body; changed lines marked).
create or replace function authz.cr_discard_version(p_version uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version for update;
  if v_ver.id is null or v_ver.status <> 'draft' then
    return;
  end if;
  -- A submitted change version is otherwise frozen (authz.booking_versions_change_guard, 20261205000630).
  perform set_config('tripnavigate.change_apply', v_ver.id::text, true);
  update public.booking_evidence e set status = 'removed', updated_at = now()
  where e.version_id = v_ver.id and e.status <> 'removed';
  update public.booking_versions v
  set status = 'discarded', discarded_at = now(), discarded_by = (select auth.uid()), updated_at = now(),
      updated_by = (select auth.uid())
  where v.id = v_ver.id;
  perform set_config('tripnavigate.change_apply', '', true);
  -- B1R2 (20261228000300): the accepted passengers, passport details and files are put back.
  perform authz.draft_passengers_settle(v_ver.id, 'given_up');
  perform authz.write_audit('booking.draft_discarded', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'baseVersionId', v_ver.revises_version_id,
      'changeRequestId', v_ver.change_request_id));
end;
$$;

-- ===========================================================================
-- 6. Deal removed by the sync (contract 4.6)
-- ===========================================================================

-- Replaces 20261119000400_b11_won_only_intake.sql:111 (latest body; changed lines marked).
create or replace function authz.remove_bitrix_deals(p_ids uuid[], p_reason text) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ids uuid[];
  v_entity uuid;
  v_ver uuid;  -- B1R2 (20261228000300)
begin
  if p_reason is null or p_reason not in ('before_sync_date', 'pipeline_not_eligible', 'stage_not_eligible',
                                         -- B1.1d
                                         'outside_entry_stage') then
    raise exception 'invalid removal reason' using errcode = '22023';
  end if;
  -- Lock the Deals in id order before reading their owner and assignees.
  select array_agg(x.id order by x.id), min(x.legal_entity_id::text)::uuid into v_ids, v_entity
  from (
    select d.id, d.legal_entity_id from public.deals d
    where d.id = any (p_ids) and d.removed_at is null and not d.is_synthetic
    order by d.id
    for update
  ) x;
  if v_ids is null then
    return 0;
  end if;
  insert into public.deal_removal_participants
    (deal_id, legal_entity_id, user_id, participation, removed_at, removed_reason)
  select d.id, d.legal_entity_id, d.owner_user_id, 'owner', now(), p_reason
  from public.deals d
  where d.id = any (v_ids) and d.owner_user_id is not null
  union
  select a.deal_id, a.legal_entity_id, a.user_id, a.assignment_kind, now(), p_reason
  from public.deal_assignments a
  where a.deal_id = any (v_ids) and a.ended_at is null
  on conflict do nothing;
  update public.deals d
  set removed_at = now(), removed_reason = p_reason, owner_user_id = null
  where d.id = any (v_ids);
  update public.deal_assignments a set ended_at = now()
  where a.deal_id = any (v_ids) and a.ended_at is null;
  -- B1R2 (20261228000300): passengers held by an open draft of a removed Deal go back to the
  -- accepted record. A draft that is busy, or a restore that fails, is left for the nightly step.
  for v_ver in
    select v.id from public.booking_versions v
    where v.deal_id = any (v_ids) and v.status = 'draft' and v.service_type = 'package' and v.revises_version_id is not null
    order by v.id
  loop
    begin
      perform authz.draft_passengers_settle(v_ver, 'deal_removed');
    exception when others then
      perform authz.write_audit('booking.passenger_restore_failed', v_entity, null, 'booking_version', v_ver, null,
        jsonb_build_object('source', 'deal_removed', 'sqlState', sqlstate));
    end;
  end loop;
  perform authz.touch_deal_list(v_entity, cardinality(v_ids), 0);
  return cardinality(v_ids);
end;
$$;

-- ===========================================================================
-- 7. Nightly prune (contract 4.7)
-- ===========================================================================

-- Replaces 20261211000200_phone_search.sql:326 (latest body; changed lines marked).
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

  -- B1R2 (20261228000300): passenger images of removed Deals and of long-open drafts. Never stops the prune.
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

commit;
