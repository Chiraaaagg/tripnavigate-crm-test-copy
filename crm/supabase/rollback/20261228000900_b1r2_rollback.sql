-- ROLLBACK ONLY - not a migration. TripNavigate CRM - Batch 1 release 2 (B1R2): puts the
-- replaced functions of 20261228000100, 000300, 000400, 000500, 000600 and 000700 back to
-- their bodies from before 20261228000100.
--
-- Contract: batch 1 release 2 (contract-release2.md), section 9.
--
-- How to use it, only with the owner's approval:
--   1. Settle every open draft that follows a confirmed booking version (submit or discard
--      each fix, apply or close each change) and check that none is left.
--   2. Check that no migration after 20261228000700 replaces a function listed below; such a
--      function needs its newer body here first.
--      Since 1 January 2027 two do: 20270101000220 (public.intake_checklist, a faster body with the
--      same answers) and 20270101000300 (authz.prune_machine_logs, which also cleans the Bitrix inbox).
--      Put the 20270101000300 body of authz.prune_machine_logs in this file first. With the old body
--      the inbox clean-up stops without any error.
--   3. Copy this file into supabase/migrations with a version after the newest applied one,
--      and apply it as a new migration. Nothing in this folder is applied by itself.
--
-- The first statement stops the file, with nothing changed, while an image of an accepted
-- passenger exists or an ID file attached in an open draft is still there.
-- The guard reads once. A passenger save that is already running can still commit an image after it.
-- Run this script in a quiet minute, and run release query 13 again afterwards: any image it then
-- shows is settled by hand with the owner's approval: authz.draft_passengers_settle with 'deal_removed'
-- while the draft is still open, with 'given_up' only once the draft is discarded.
-- A removed Deal keeps its images: such a draft is settled the same way first.
-- After this script, put authz.traveller_id_proofs_detach of 20261228000100 back before that settle and
-- this file's body of it afterwards: only the release 2 body keeps the accepted ID files of a passenger
-- who is put back.
--
-- Restored (same signature, attributes, owner and grants; body copied from file:lines):
--   authz.traveller_id_proofs_detach: 20261120000100:217-242
--   authz.deal_traveller_seq_high: 20261202000200:362-372
--   authz.booking_version_freeze: 20261205000630:64-109
--   public.booking_discard_draft: 20261119000300:1158-1188
--   authz.cr_discard_version: 20261205000620:193-215
--   authz.prune_machine_logs: 20261211000200:326-419
--   public.traveller_identity_save: 20261210000100:190-352
--   public.visa_application_set_row: 20261202000140:585-780
--   authz.visa_applicant_json: 20261202000120:207-286
--   authz.visa_applicants_json: 20261119000500:470-496
--   authz.flight_travellers_json: 20261201000120:196-213
--   authz.task_participants_json: 20261119000300:1816-1832
--   public.traveller_id_proof_begin: 20261206000200:7517-7603
--   public.traveller_id_proof_remove: 20261120000100:490-523
--   authz.traveller_id_proofs_json: 20261120000100:297-309
--   authz.booking_issues: 20261214000200:52-163
--   public.intake_checklist: 20261214000200:169-434
--   public.traveller_id_proofs_for_task: 20261203000100:602-636
--   public.traveller_id_proofs_for_deal: 20261120000100:593-615
--   public.deal_documents_list: 20261121000110:95-186
--   public.traveller_id_proof_authorize_download: 20261120000100:528-550
--   public.bitrix_id_proof_copy_claim: 20261120000700:252-316
--   public.purchase_task_reassign: 20261227000100:105-199
--   public.flight_group_reassign: 20261227000100:205-316
--   public.deal_travellers_save: 20261227000300:33-194
--   public.deal_traveller_name_fill: 20261206000200:3215-3353
--
-- Rebuilt on the bodies above, so an app that names the passenger it shows keeps working:
--   public.traveller_id_proof_begin with nine arguments: the body from before release 2, with the test
--     of the name the form showed.
--   public.traveller_identity_save with five arguments: the four-argument command, with the same test.
--
-- Stays as release 2 left it:
--   authz.booking_draft_passenger_images with its guard, public.traveller_id_proofs.draft_version_id
--     with its key and index, and the nine new functions of authz: kept, unused after this file.
--   authz.notice_kinds, authz.notice_link and authz.notice_row_visible: notices of the kind
--     task_moved_away may exist and stay readable; the two reassign commands write no new one.
--   Every row: this file writes no data, no grant, no trigger and no switch.
--
-- Apply history: run on no database (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

do $$
begin
  if exists (select 1 from authz.booking_draft_passenger_images) then
    raise exception 'passenger images exist: settle every open draft first' using errcode = '55000';
  end if;
  if exists (select 1 from public.traveller_id_proofs f where f.draft_version_id is not null and f.status <> 'removed') then
    raise exception 'draft files exist: settle every open draft first' using errcode = '55000';
  end if;
end;
$$;

-- ===========================================================================
-- 1. Passenger images: the functions of 20261228000100
-- ===========================================================================

-- From 20261120000100_b12_traveller_id_proof.sql:217-242.
create or replace function authz.traveller_id_proofs_detach() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_reason text;
  v_file record;
begin
  if tg_op = 'DELETE' then
    v_reason := 'traveller_removed';
  elsif authz.traveller_name_key(new.full_name) is distinct from authz.traveller_name_key(old.full_name) then
    v_reason := 'traveller_changed';
  else
    return null;
  end if;
  for v_file in
    update public.traveller_id_proofs f
    set status = 'removed', removed_reason = v_reason, removed_at = now(), removed_by = (select auth.uid())
    where f.traveller_id = old.id and f.status <> 'removed'
    returning f.id, f.deal_id, f.legal_entity_id
  loop
    perform authz.write_audit('booking.id_proof_detached', v_file.legal_entity_id,
      (select d.branch_id from public.deals d where d.id = v_file.deal_id), 'traveller_id_proof', v_file.id, null,
      jsonb_build_object('dealId', v_file.deal_id, 'fileId', v_file.id, 'reason', v_reason));
  end loop;
  return null;
end;
$$;

-- From 20261202000200_visa_booking_form.sql:362-372.
create or replace function authz.deal_traveller_seq_high(p_deal uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select greatest(
    coalesce((select max(t.seq) from public.deal_travellers t where t.deal_id = p_deal), 0),
    coalesce((select max(s.seq) from public.booking_version_travellers s
              join public.booking_versions v on v.id = s.booking_version_id
              where v.deal_id = p_deal), 0),
    coalesce((select max(a.traveller_seq) from public.visa_applications a where a.deal_id = p_deal), 0),
    coalesce((select max(f.traveller_seq) from public.deal_traveller_fills f where f.deal_id = p_deal), 0),
    coalesce((select max(r.traveller_seq) from public.flight_ticket_revisions r where r.deal_id = p_deal), 0))
$$;

-- ===========================================================================
-- 2. Submitted, applied or given up: the functions of 20261228000300
-- ===========================================================================

-- From 20261205000630_change_apply.sql:64-109.
create or replace function authz.booking_version_freeze(p_version uuid, p_base uuid) returns public.booking_versions
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_deal public.deals%rowtype;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version;
  select * into v_deal from public.deals d where d.id = v_ver.deal_id;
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

-- From 20261119000300_b11_revision.sql:1158-1188.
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
  perform authz.write_audit('booking.draft_discarded', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'baseVersionId', v_ver.revises_version_id));
  return jsonb_build_object('outcome', 'discarded');
end;
$$;

-- From 20261205000620_change_request_commands.sql:193-215.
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
  perform authz.write_audit('booking.draft_discarded', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'baseVersionId', v_ver.revises_version_id,
      'changeRequestId', v_ver.change_request_id));
end;
$$;

-- From 20261211000200_phone_search.sql:326-419.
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
-- 3. Passport details: the functions of 20261228000400
-- ===========================================================================

-- From 20261210000100_age_from_date_of_birth.sql:190-352.
create or replace function public.traveller_identity_save(p_deal_id uuid, p_seq integer, p_expected_row_version integer, p_fields jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_trav public.deal_travellers%rowtype;
  v_old public.traveller_identities%rowtype;
  v_bad text[];
  v_dob date;
  v_nat text;
  v_pass text;
  v_exp date;
  v_row integer;
  v_branch uuid;
  -- Booking form
  v_dom date;
  v_phone text;
  v_email text;
  v_extra text[];  -- VN
  -- Booking reliability B2-1 (20261210000100)
  v_draft public.booking_versions%rowtype;
  v_draft_from integer;
  v_age_before integer;
  v_age_after integer;
begin
  perform authz.refuse_removed_deal(p_deal_id);
  if p_deal_id is null or not authz.b11_can_edit_identity(p_deal_id, p_seq) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.service_items_enabled() then
    raise exception 'service_items_disabled' using errcode = '55000';
  end if;
  if authz.deal_not_active(p_deal_id) then
    raise exception 'deal_not_active' using errcode = '55000';
  end if;
  -- B2-1: the open package draft first (the lock order of the other saves); its version moves when the stored age does.
  select * into v_draft from public.booking_versions v
  where v.deal_id = p_deal_id and v.status = 'draft' and v.service_type = 'package' for update;
  select * into v_trav from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq for update;
  if v_trav.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_age_before := v_trav.age_years;  -- B2-1
  select * into v_old from public.traveller_identities x where x.traveller_id = v_trav.id for update;
  perform authz.require_row_version(p_expected_row_version, coalesce(v_old.row_version, 0));
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'identity';
  end if;
  v_bad := authz.b11_unknown_keys(p_fields, array['dateOfBirth', 'nationality', 'passportNumber', 'passportExpiry',
    'dateOfMarriage', 'phone', 'email', 'extraPhones']);  -- VN extraPhones
  v_dob := authz.b11_date(p_fields -> 'dateOfBirth', date '1900-01-01', current_date - 1);
  if p_fields ? 'dateOfBirth' and jsonb_typeof(p_fields -> 'dateOfBirth') <> 'null' and v_dob is null then
    v_bad := v_bad || 'dateOfBirth'::text;
  end if;
  v_nat := authz.b11_text(p_fields -> 'nationality');
  if not authz.sf_text_ok(p_fields -> 'nationality', 60, false) or length(v_nat) < 2 then
    v_bad := v_bad || 'nationality'::text;
  end if;
  v_pass := nullif(upper(regexp_replace(coalesce(authz.b11_text(p_fields -> 'passportNumber'), ''), '[ -]', '', 'g')), '');
  if (p_fields ? 'passportNumber' and jsonb_typeof(p_fields -> 'passportNumber') not in ('string', 'null'))
     or (v_pass is not null and v_pass !~ '^[A-Z0-9]{6,15}$') then
    v_bad := v_bad || 'passportNumber'::text;
  end if;
  v_exp := authz.sf_date(p_fields -> 'passportExpiry');
  if p_fields ? 'passportExpiry' and jsonb_typeof(p_fields -> 'passportExpiry') <> 'null' and v_exp is null then
    v_bad := v_bad || 'passportExpiry'::text;
  end if;
  -- Booking form: extras (absent = unchanged).
  if p_fields ? 'dateOfMarriage' then
    v_dom := authz.b11_date(p_fields -> 'dateOfMarriage', date '1900-01-01', current_date);
    if (jsonb_typeof(p_fields -> 'dateOfMarriage') <> 'null' and v_dom is null) or v_dom < v_dob then
      v_bad := v_bad || 'dateOfMarriage'::text;
    end if;
  else
    v_dom := v_old.date_of_marriage;
    if v_dom < v_dob then v_bad := v_bad || 'dateOfMarriage'::text; end if;
  end if;
  if p_fields ? 'phone' then
    v_phone := authz.bf_phone(authz.b11_text(p_fields -> 'phone'));
    if jsonb_typeof(p_fields -> 'phone') not in ('string', 'null')
       or (authz.b11_text(p_fields -> 'phone') is not null and v_phone is null) then
      v_bad := v_bad || 'phone'::text;
    end if;
  else
    v_phone := v_old.phone;
  end if;
  if p_fields ? 'email' then
    v_email := lower(authz.b11_text(p_fields -> 'email'));
    if jsonb_typeof(p_fields -> 'email') not in ('string', 'null')
       or (v_email is not null and (length(v_email) > 254 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')) then
      v_bad := v_bad || 'email'::text;
    end if;
  else
    v_email := v_old.email;
  end if;
  -- VN: extra phones (absent = unchanged; null or [] = none), each by the phone rule, at most 3.
  if p_fields ? 'extraPhones' then
    if jsonb_typeof(p_fields -> 'extraPhones') = 'null' then
      v_extra := '{}'::text[];
    elsif jsonb_typeof(p_fields -> 'extraPhones') <> 'array'
          or exists (select 1 from jsonb_array_elements(p_fields -> 'extraPhones') x where jsonb_typeof(x) <> 'string') then
      v_bad := v_bad || 'extraPhones'::text;
    else
      v_extra := array(select authz.bf_phone(x) from jsonb_array_elements_text(p_fields -> 'extraPhones') x
                       where btrim(x) <> '');
      if not authz.vn_phones_ok(v_extra) then
        v_bad := v_bad || 'extraPhones'::text;
      end if;
    end if;
  else
    v_extra := coalesce(v_old.extra_phones, '{}'::text[]);
  end if;
  if cardinality(v_bad) > 0 then
    raise exception 'invalid_input' using errcode = '22023', hint = array_to_string(v_bad, ',');
  end if;

  if v_dob is null and v_nat is null and v_pass is null and v_exp is null
     and v_dom is null and v_phone is null and v_email is null and cardinality(v_extra) = 0 then  -- VN extra phones
    delete from public.traveller_identities x where x.traveller_id = v_trav.id;
    v_row := 0;
  elsif v_old.traveller_id is null then
    insert into public.traveller_identities (traveller_id, deal_id, legal_entity_id, date_of_birth, nationality,
      passport_number, passport_expiry, date_of_marriage, phone, email, updated_by, extra_phones)
    values (v_trav.id, p_deal_id, v_trav.legal_entity_id, v_dob, v_nat, v_pass, v_exp, v_dom, v_phone, v_email,
      (select auth.uid()), v_extra)
    returning row_version into v_row;
  else
    update public.traveller_identities x
    set date_of_birth = v_dob, nationality = v_nat, passport_number = v_pass, passport_expiry = v_exp,
        date_of_marriage = v_dom, phone = v_phone, email = v_email, extra_phones = v_extra,  -- VN
        row_version = x.row_version + 1, updated_by = (select auth.uid())
    where x.traveller_id = v_trav.id
    returning row_version into v_row;
  end if;
  -- B2-1: the identity trigger re-derived a child's or infant's age from the date of birth
  -- on the trip start; a changed stored age moves the draft's version (its hash already follows).
  select t.age_years into v_age_after from public.deal_travellers t where t.id = v_trav.id;
  if v_draft.id is not null and v_age_after is distinct from v_age_before then
    v_draft_from := v_draft.row_version;
    v_draft := authz.bump_package_version(v_draft.id);
  end if;

  select d.branch_id into v_branch from public.deals d where d.id = p_deal_id;
  -- Field names only; never the values.
  perform authz.write_audit('booking.traveller_identity_saved', v_trav.legal_entity_id, v_branch, 'deal', p_deal_id, null,
    jsonb_build_object('seq', p_seq, 'changedFields', to_jsonb(array_remove(array[
      case when v_old.date_of_birth is distinct from v_dob then 'dateOfBirth' end,
      case when v_old.nationality is distinct from v_nat then 'nationality' end,
      case when v_old.passport_number is distinct from v_pass then 'passportNumber' end,
      case when v_old.passport_expiry is distinct from v_exp then 'passportExpiry' end,
      case when v_old.date_of_marriage is distinct from v_dom then 'dateOfMarriage' end,
      case when v_old.phone is distinct from v_phone then 'phone' end,
      case when v_old.email is distinct from v_email then 'email' end,
      case when coalesce(v_old.extra_phones, '{}'::text[]) is distinct from v_extra then 'extraPhones' end], null)),
      'rowVersion', v_row)
    || case when v_draft_from is not null then jsonb_build_object('ageDerived', true) else '{}'::jsonb end);  -- B2-1
  return jsonb_build_object('seq', p_seq, 'rowVersion', v_row)
    -- B2-1: only when this save changed the stored age.
    || case when v_draft_from is not null
            then jsonb_build_object('ageYears', v_age_after,
                   'draftRowVersion', jsonb_build_object('from', v_draft_from, 'to', v_draft.row_version))
            else '{}'::jsonb end;
end;
$$;

-- The signature of release 2, on the restored command. The command checks the caller's right, holds the
-- passenger row and writes; another name than the stored one then takes everything back.
create or replace function public.traveller_identity_save(p_deal_id uuid, p_seq integer, p_expected_row_version integer, p_fields jsonb,
  p_shown_name text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_result jsonb;
begin
  v_result := public.traveller_identity_save(p_deal_id, p_seq, p_expected_row_version, p_fields);
  if p_shown_name is not null
     and authz.traveller_name_key(p_shown_name) is distinct from
         (select authz.traveller_name_key(t.full_name) from public.deal_travellers t
          where t.deal_id = p_deal_id and t.seq = p_seq) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  return v_result;
end;
$$;

-- From 20261202000140_visa_review_fixes.sql:585-780.
create or replace function public.visa_application_set_row(p_application_id uuid, p_expected_row_version integer, p_fields jsonb,
  p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_app public.visa_applications%rowtype;
  v_facts jsonb;
  v_passport boolean;
  v_command text := 'visa_application_set_row';
  v_payload jsonb := jsonb_build_object('applicationId', p_application_id, 'expectedRowVersion', p_expected_row_version,
                                        'fields', p_fields);
  v_result jsonb;
  v_bad text[] := '{}';
  v_date date;
  v_time text;
  v_remark text;
  v_kind text;
  v_jreq boolean;
  v_jplace text;
  v_docs jsonb := '[]'::jsonb;
  v_doc jsonb;
  v_pass text;
  v_trav public.deal_travellers%rowtype;
  v_ident public.traveller_identities%rowtype;
  v_changed text[];
  v_not text[];
begin
  v_app := authz.visa_lock_application(p_application_id);
  v_result := authz.visa_replay(v_app.legal_entity_id, p_request_id, v_command, v_payload);
  if v_result is not null then
    return v_result;
  end if;
  -- 20261202000140 (finding 3): follow the booking first, so a removed traveller is never edited.
  perform authz.visa_require_open(v_app, false, false);
  perform authz.visa_sync_task(v_app.task_id, null);
  select * into v_app from public.visa_applications a where a.id = p_application_id;
  perform authz.visa_require_open(v_app, false, false);
  perform authz.require_row_version(p_expected_row_version, v_app.row_version);
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  v_facts := authz.visa_task_facts(v_app.task_id);
  v_passport := authz.visa_is_passport_task(v_app.task_id);
  v_bad := authz.b11_unknown_keys(p_fields, array['appointmentDate', 'appointmentTime', 'remark', 'documents',
    'passportNumber', 'visaKind', 'jurisdiction', 'jurisdictionPlace']);
  if v_app.state <> 'docs_pending' and (p_fields ?| array['appointmentDate', 'appointmentTime', 'documents', 'visaKind',
                                                          'jurisdiction', 'jurisdictionPlace']) then
    raise exception 'wrong_state' using errcode = '55000';
  end if;

  -- Appointment date and time.
  v_date := v_app.appointment_date;
  if p_fields ? 'appointmentDate' then
    v_date := authz.sf_date(p_fields -> 'appointmentDate');
    if jsonb_typeof(p_fields -> 'appointmentDate') <> 'null' and v_date is null then
      v_bad := v_bad || 'appointmentDate'::text;
    end if;
  end if;
  v_time := v_app.appointment_time;
  if p_fields ? 'appointmentTime' then
    v_time := authz.b11_text(p_fields -> 'appointmentTime');
    if jsonb_typeof(p_fields -> 'appointmentTime') not in ('string', 'null')
       or (v_time is not null and v_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') then
      v_bad := v_bad || 'appointmentTime'::text;
    end if;
  end if;
  if v_time is not null and v_date is null and not ('appointmentTime' = any (v_bad)) then
    v_bad := v_bad || 'appointmentTime'::text;
  end if;
  -- Remark.
  v_remark := v_app.remark;
  if p_fields ? 'remark' then
    if not authz.sf_text_ok(p_fields -> 'remark', 300, false) then
      v_bad := v_bad || 'remark'::text;
    end if;
    v_remark := authz.b11_text(p_fields -> 'remark');
  end if;
  -- Documents: [{documentId, received}] of this application, not removed.
  if p_fields ? 'documents' then
    if jsonb_typeof(p_fields -> 'documents') <> 'array'
       or exists (select 1 from jsonb_array_elements(p_fields -> 'documents') x
                  where jsonb_typeof(x) <> 'object'
                     or cardinality(authz.b11_unknown_keys(x, array['documentId', 'received'])) > 0
                     or jsonb_typeof(x -> 'received') is distinct from 'boolean'
                     or jsonb_typeof(x -> 'documentId') is distinct from 'string'
                     or (x ->> 'documentId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     or not exists (select 1 from public.visa_application_documents d
                                    where d.id = (x ->> 'documentId')::uuid and d.application_id = v_app.id
                                      and d.removed_at is null))
       or (select count(*) from jsonb_array_elements(p_fields -> 'documents'))
          <> (select count(distinct x ->> 'documentId') from jsonb_array_elements(p_fields -> 'documents') x) then
      v_bad := v_bad || 'documents'::text;
    else
      v_docs := p_fields -> 'documents';
    end if;
  end if;
  -- Kind: visa task only, only while Sales left it blank.
  v_kind := v_app.visa_kind;
  if p_fields ? 'visaKind' then
    v_kind := authz.b11_text(p_fields -> 'visaKind');
    if v_passport or authz.visa_sales_kind(v_facts) is not null
       or jsonb_typeof(p_fields -> 'visaKind') not in ('string', 'null')
       or (v_kind is not null and v_kind not in ('e_visa', 'sticker')) then
      v_bad := v_bad || 'visaKind'::text;
    end if;
  end if;
  -- Jurisdiction: sticker visa (effective), Sales blank.
  v_jreq := v_app.jurisdiction_required;
  v_jplace := v_app.jurisdiction_place;
  if p_fields ?| array['jurisdiction', 'jurisdictionPlace'] then
    if v_passport or authz.visa_sales_jurisdiction(v_facts) is not null
       or coalesce(authz.visa_sales_kind(v_facts), v_kind) is distinct from 'sticker' then
      v_bad := v_bad || 'jurisdiction'::text;
    else
      if p_fields ? 'jurisdiction' then
        if jsonb_typeof(p_fields -> 'jurisdiction') = 'null' then
          v_jreq := null;
        elsif jsonb_typeof(p_fields -> 'jurisdiction') = 'string' and (p_fields ->> 'jurisdiction') in ('yes', 'no') then
          v_jreq := (p_fields ->> 'jurisdiction') = 'yes';
        else
          v_bad := v_bad || 'jurisdiction'::text;
        end if;
      end if;
      if p_fields ? 'jurisdictionPlace' then
        if not authz.sf_text_ok(p_fields -> 'jurisdictionPlace', 120, false) then
          v_bad := v_bad || 'jurisdictionPlace'::text;
        end if;
        v_jplace := regexp_replace(authz.b11_text(p_fields -> 'jurisdictionPlace'), '\s+', ' ', 'g');
      elsif v_jreq is not true then
        v_jplace := null;
      end if;
      if (v_jreq is true) <> (v_jplace is not null) and not ('jurisdictionPlace' = any (v_bad)) then
        v_bad := v_bad || 'jurisdictionPlace'::text;
      end if;
    end if;
  end if;
  if coalesce(authz.visa_sales_kind(v_facts), v_kind) is distinct from 'sticker' and authz.visa_sales_jurisdiction(v_facts) is null then
    -- Jurisdiction belongs to sticker visas only.
    v_jreq := null;
    v_jplace := null;
  end if;
  -- Passport number (V2): written to the traveller identity record only.
  if p_fields ? 'passportNumber' then
    v_pass := nullif(upper(regexp_replace(coalesce(authz.b11_text(p_fields -> 'passportNumber'), ''), '[ -]', '', 'g')), '');
    select * into v_trav from public.deal_travellers t where t.deal_id = v_app.deal_id and t.seq = v_app.traveller_seq;
    if jsonb_typeof(p_fields -> 'passportNumber') not in ('string', 'null')
       or (v_pass is not null and v_pass !~ '^[A-Z0-9]{6,15}$') or v_trav.id is null then
      v_bad := v_bad || 'passportNumber'::text;
    end if;
  end if;
  if cardinality(v_bad) > 0 then
    raise exception 'invalid_input' using errcode = '22023', hint = array_to_string(v_bad, ',');
  end if;

  update public.visa_applications a
  set appointment_date = v_date, appointment_time = v_time, remark = v_remark, visa_kind = v_kind,
      jurisdiction_required = v_jreq, jurisdiction_place = v_jplace,
      row_version = a.row_version + 1, updated_by = (select auth.uid()), updated_at = now()
  where a.id = v_app.id
  returning * into v_app;
  for v_doc in select x from jsonb_array_elements(v_docs) x loop
    update public.visa_application_documents d
    set status = case when (v_doc ->> 'received')::boolean then 'received' else 'not_received' end,
        received_at = case when (v_doc ->> 'received')::boolean then coalesce(d.received_at, now()) end,
        received_by = case when (v_doc ->> 'received')::boolean then coalesce(d.received_by, (select auth.uid())) end,
        updated_at = now()
    where d.id = (v_doc ->> 'documentId')::uuid
      and d.status is distinct from case when (v_doc ->> 'received')::boolean then 'received' else 'not_received' end;
  end loop;
  if p_fields ? 'passportNumber' then
    select * into v_ident from public.traveller_identities x where x.traveller_id = v_trav.id;
    if v_ident.passport_number is distinct from v_pass then
      -- Same rules and audit row as the booking form (traveller_identity_save).
      perform public.traveller_identity_save(v_app.deal_id, v_app.traveller_seq, coalesce(v_ident.row_version, 0),
        jsonb_strip_nulls(jsonb_build_object(
          'dateOfBirth', to_char(v_ident.date_of_birth, 'YYYY-MM-DD'), 'nationality', v_ident.nationality,
          'passportExpiry', to_char(v_ident.passport_expiry, 'YYYY-MM-DD')))
        || jsonb_build_object('passportNumber', v_pass));
    end if;
  end if;

  v_changed := array(select k from jsonb_object_keys(p_fields) k order by k);
  perform authz.visa_audit('visa.application_row_saved', v_app.id, null, jsonb_build_object(
    'changedFields', to_jsonb(v_changed),
    'documentsReceived', (select count(*) from public.visa_application_documents d
                          where d.application_id = v_app.id and d.removed_at is null and d.status = 'received'),
    'documentsTotal', (select count(*) from public.visa_application_documents d
                       where d.application_id = v_app.id and d.removed_at is null),
    'rowVersion', v_app.row_version));
  v_not := authz.visa_not_ready(v_app, v_facts);
  v_result := jsonb_build_object('outcome', 'updated', 'applicationId', v_app.id, 'rowVersion', v_app.row_version,
    'state', v_app.state, 'ready', cardinality(v_not) = 0, 'notReady', to_jsonb(v_not), 'closed', false,
    'taskCompleted', false);
  return authz.visa_remember(v_app.legal_entity_id, p_request_id, v_command, v_payload, v_result);
end;
$$;

-- From 20261202000120_visa_desk_reads.sql:207-286.
create or replace function authz.visa_applicant_json(p_application uuid, p_va boolean, p_facts jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'applicationId', a.id, 'seq', a.traveller_seq, 'fullName', coalesce(cur.full_name, a.traveller_name_snapshot),
    'type', coalesce(cur.traveller_type, a.traveller_type_snapshot), 'ageYears', cur.age_years, 'rowVersion', a.row_version,
    'state', a.state,
    'stateText', case
      when a.state = 'docs_pending' and a.removed_at is not null then 'Removed from the booking'
      when a.state = 'docs_pending' and cardinality(nr.tokens) = 0 then 'Ready'
      when a.state = 'docs_pending' then 'Not applied'
      when a.state in ('submitted', 'decision_pending') then 'Applied · waiting for decision'
      when a.state = 'issued' then 'Approved'
      when a.state = 'refused' then 'Rejected'
      else 'Withdrawn' end,
    'ready', cardinality(nr.tokens) = 0, 'notReady', to_jsonb(nr.tokens), 'removed', a.removed_at is not null,
    'superseded', a.superseded_at is not null, 'secondApplication', a.reapplication_of_id is not null,
    'previousApplicationId', a.reapplication_of_id,
    'travellerChanged', case when authz.visa_traveller_changed(a)
                             then jsonb_build_object('was', a.traveller_name_snapshot, 'now', cur.full_name) end,
    'passport', case when p_va and a.removed_at is null and authz.can_read_traveller_identity(a.deal_id, a.traveller_seq) then (
        select jsonb_build_object('number', x.passport_number, 'identityRowVersion', x.row_version)
        from public.deal_travellers dt left join public.traveller_identities x on x.traveller_id = dt.id
        where dt.deal_id = a.deal_id and dt.seq = a.traveller_seq) end,
    'visaKind', authz.visa_kind_json(a, p_facts), 'jurisdiction', authz.visa_jurisdiction_json(a, p_facts),
    'appointment', jsonb_build_object('date', to_char(a.appointment_date, 'YYYY-MM-DD'), 'time', a.appointment_time),
    'remark', a.remark,
    'documents', (select coalesce(jsonb_agg(jsonb_build_object(
        'documentId', d.id, 'catalogueCode', d.catalogue_code, 'label', d.label, 'status', d.status, 'source', d.source,
        'remark', d.remark, 'receivedAt', d.received_at,
        'files', (select coalesce(jsonb_agg(jsonb_build_object('evidenceId', e.id, 'fileName', e.file_name)
                                           order by e.stored_at, e.id), '[]'::jsonb)
                  from public.department_evidence e where e.visa_document_id = d.id and e.status = 'stored'))
        order by coalesce(cat.ord, 1000), d.created_at, d.id), '[]'::jsonb)
      from public.visa_application_documents d
      left join authz.visa_document_catalogue() cat on cat.code = d.catalogue_code
      where d.application_id = a.id and d.removed_at is null),
    'documentsReceived', (select count(*)::integer from public.visa_application_documents d
                          where d.application_id = a.id and d.removed_at is null and d.status = 'received'),
    'documentsTotal', (select count(*)::integer from public.visa_application_documents d
                       where d.application_id = a.id and d.removed_at is null),
    'applied', case when a.state <> 'docs_pending' and (a.submitted_at is not null or a.applied_on is not null) then jsonb_build_object(
        'reference', a.reference, 'appliedOn', to_char(a.applied_on, 'YYYY-MM-DD'), 'clubId', a.club_id,
        'clubWith', (select coalesce(jsonb_agg(authz.visa_app_name(o) order by o.traveller_seq), '[]'::jsonb)
                     from public.visa_applications o where a.club_id is not null and o.club_id = a.club_id and o.id <> a.id),
        'remark', a.applied_remark, 'passportTaken', a.passport_taken_at is not null) end,
    'decision', case when a.state in ('issued', 'refused', 'withdrawn') then jsonb_build_object(
        'outcome', case a.state when 'issued' then 'approved' when 'refused' then 'rejected' else 'withdrawn' end,
        'at', case when a.state = 'withdrawn' then coalesce(a.customer_informed_at, a.updated_at) else a.outcome_at end,
        'remark', a.decision_remark,
        'reason', case when a.state = 'refused' then a.refusal_reason when a.state = 'withdrawn' then a.withdraw_reason end,
        'proof', (select jsonb_build_object('evidenceId', e.id, 'fileName', e.file_name)
                  from public.department_evidence e where e.id = a.outcome_evidence_id)) end,
    'handover', case when a.state in ('issued', 'refused', 'withdrawn') then jsonb_build_object(
        'kind', case when a.evisa_sent_at is not null then 'evisa'
                     when a.handover_method is not null then 'method'
                     when a.visa_kind = 'e_visa' and a.state = 'refused' and a.customer_informed_at is not null then 'customer_told'
                     when a.documents_returned_at is not null then 'legacy_returned' end,
        'recipientEmail', a.evisa_recipient_email,
        'sentAt', coalesce(a.evisa_sent_at, case when a.handover_method is null then a.documents_returned_at end),
        'method', a.handover_method, 'courierNumber', a.courier_number,
        'deliveredOn', to_char(a.delivered_on, 'YYYY-MM-DD'), 'remark', a.handover_remark) end,
    'closed', case when a.closed_at is not null then jsonb_build_object('at', a.closed_at, 'reason', a.closed_reason) end,
    'fees', (select coalesce(jsonb_agg(authz.visa_fee_json(c.id) order by c.created_at, c.id), '[]'::jsonb)
             from public.department_cost_entries c where c.application_id = a.id),
    'can', jsonb_build_object(
      'edit', p_va and a.closed_at is null and a.removed_at is null and a.state = 'docs_pending',
      'select', p_va and cardinality(nr.tokens) = 0,
      'decide', p_va and a.closed_at is null and a.state in ('submitted', 'decision_pending'),
      'handover', p_va and a.closed_at is null and a.state in ('issued', 'refused')
                  and a.handover_method is null and a.evisa_sent_at is null,
      'deliver', p_va and a.closed_at is null and a.handover_method in ('office', 'executive'),
      'withdraw', p_va and a.closed_at is null and a.state in ('docs_pending', 'submitted', 'decision_pending'),
      'reapply', p_va and a.state = 'refused' and a.removed_at is null,
      'confirmTraveller', p_va and authz.visa_traveller_changed(a)))
  from public.visa_applications a
  left join lateral (select s.* from public.booking_version_travellers s
                     where s.booking_version_id = authz.task_current_version(a.task_id) and s.seq = a.traveller_seq) cur on true
  cross join lateral (select authz.visa_not_ready(a, p_facts) as tokens) nr
  where a.id = p_application
$$;

-- From 20261119000500_b11_department_forms.sql:470-496.
create or replace function authz.visa_applicants_json(p_task uuid, p_identity boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  with t as (
    select t.*, authz.task_current_version(t.id) as cur from public.fulfilment_tasks t where t.id = p_task
  ), seqs as (
    select a.traveller_seq as seq from public.visa_applications a join t on a.task_id = t.id
    union
    select s from t cross join unnest(authz.item_participant_seqs(t.service_item_id, t.cur)) s
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'applicationId', a.id, 'seq', q.seq, 'fullName', s.full_name, 'type', s.traveller_type, 'ageYears', s.age_years,
      'state', a.state, 'documents', coalesce(a.documents, '{}'::jsonb), 'reference', a.reference,
      'appointmentAt', a.appointment_at, 'appointmentPlace', a.appointment_place, 'submittedAt', a.submitted_at,
      'outcomeAt', a.outcome_at, 'customerInformedAt', a.customer_informed_at, 'documentsReturnedAt', a.documents_returned_at,
      'documentsReturnedByName', rp.display_name, 'rowVersion', a.row_version, 'closed', coalesce(authz.visa_application_closed(a), false))
    || case when p_identity then jsonb_build_object('identity', case when authz.can_read_traveller_identity(t.deal_id, q.seq) then coalesce((
         select jsonb_build_object('dateOfBirth', to_char(x.date_of_birth, 'YYYY-MM-DD'), 'nationality', x.nationality,
           'passportNumber', x.passport_number, 'passportExpiry', to_char(x.passport_expiry, 'YYYY-MM-DD'), 'rowVersion', x.row_version)
         from public.deal_travellers dt join public.traveller_identities x on x.traveller_id = dt.id
         where dt.deal_id = t.deal_id and dt.seq = q.seq), 'null'::jsonb) end) else '{}'::jsonb end
    order by q.seq), '[]'::jsonb)
  from seqs q
  cross join t
  left join public.visa_applications a on a.task_id = t.id and a.traveller_seq = q.seq
  left join public.booking_version_travellers s on s.booking_version_id = t.cur and s.seq = q.seq
  left join public.staff_profiles rp on rp.user_id = a.documents_returned_by
$$;

-- From 20261201000120_flight_workspace_reads.sql:196-213.
create or replace function authz.flight_travellers_json(p_task uuid, p_version uuid, p_identity boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('seq', s.seq, 'fullName', s.full_name, 'type', s.traveller_type,
      'ageYears', s.age_years, 'specialNeeds', s.special_needs)
    || case when p_identity and authz.can_read_traveller_identity(t.deal_id, s.seq) then coalesce((
         select jsonb_build_object('identity', jsonb_build_object('dateOfBirth', to_char(x.date_of_birth, 'YYYY-MM-DD'),
           'nationality', x.nationality, 'passportNumber', x.passport_number,
           'passportExpiry', to_char(x.passport_expiry, 'YYYY-MM-DD')))
         from public.deal_travellers dt join public.traveller_identities x on x.traveller_id = dt.id
         where dt.deal_id = t.deal_id and dt.seq = s.seq),
         jsonb_build_object('identity', jsonb_build_object('dateOfBirth', null, 'nationality', null, 'passportNumber', null,
           'passportExpiry', null)))
       else '{}'::jsonb end
    order by s.seq), '[]'::jsonb)
  from public.fulfilment_tasks t
  join public.booking_version_travellers s on s.booking_version_id = p_version
  where t.id = p_task and s.seq = any (authz.item_participant_seqs(t.service_item_id, p_version))
$$;

-- From 20261119000300_b11_revision.sql:1816-1832.
create or replace function authz.task_participants_json(p_task uuid, p_identity boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('seq', s.seq, 'fullName', s.full_name, 'type', s.traveller_type,
      'ageYears', s.age_years, 'specialNeeds', s.special_needs)
    || case when p_identity and authz.can_read_traveller_identity(t.deal_id, s.seq) then coalesce((
         select jsonb_build_object('dateOfBirth', to_char(x.date_of_birth, 'YYYY-MM-DD'), 'nationality', x.nationality,
           'passportNumber', x.passport_number, 'passportExpiry', to_char(x.passport_expiry, 'YYYY-MM-DD'))
         from public.deal_travellers dt join public.traveller_identities x on x.traveller_id = dt.id
         where dt.deal_id = t.deal_id and dt.seq = s.seq),
         jsonb_build_object('dateOfBirth', null, 'nationality', null, 'passportNumber', null, 'passportExpiry', null))
       else '{}'::jsonb end
    order by s.seq), '[]'::jsonb)
  from public.fulfilment_tasks t
  join public.booking_version_travellers s on s.booking_version_id = authz.task_current_version(t.id)
  where t.id = p_task
    and s.seq = any (authz.item_participant_seqs(t.service_item_id, authz.task_current_version(t.id)))
$$;

-- ===========================================================================
-- 4. ID files: the functions of 20261228000500
-- ===========================================================================

-- From 20261206000200_conflict_code_all.sql:7517-7603.
create or replace function public.traveller_id_proof_begin(
  p_deal_id uuid, p_seq integer, p_request_id uuid, p_consent boolean, p_file_name text, p_mime text,
  p_size_bytes integer, p_sha256 text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_traveller public.deal_travellers%rowtype;
  v_existing public.traveller_id_proofs%rowtype;
  v_name text := btrim(left(btrim(regexp_replace(coalesce(p_file_name, ''), '[^A-Za-z0-9._ -]', '_', 'g')), 120));
  v_sha text := lower(btrim(coalesce(p_sha256, '')));
  v_id uuid := gen_random_uuid();
  v_path text;
begin
  perform authz.refuse_removed_deal(p_deal_id);
  select * into v_deal from public.deals d where d.id = p_deal_id for no key update;
  if v_deal.id is null or not authz.can_edit_booking_draft(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.service_items_enabled() then
    raise exception 'service_items_disabled' using errcode = '55000';
  end if;
  if authz.deal_not_active(p_deal_id) then
    raise exception 'deal_not_active' using errcode = '55000';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_seq is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'seq';
  end if;
  -- DEC-39: the customer's consent to share this ID for this booking.
  if p_consent is distinct from true then
    raise exception 'consent_required' using errcode = '22023';
  end if;
  -- Review D3-1: FOR SHARE conflicts with the row lock of a rename or delete
  -- (deal_travellers_save): a save waits for this upload's commit, so its
  -- detach sees the new proof; a begin that waited for a save reads the row
  -- as saved (a deleted row is not_found).
  select * into v_traveller from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq for share;
  if v_traveller.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  select * into v_existing from public.traveller_id_proofs f
  where f.deal_id = p_deal_id and f.request_id = p_request_id;
  if v_existing.id is not null then
    if v_existing.uploaded_by is distinct from (select auth.uid()) or v_existing.traveller_id is distinct from v_traveller.id
       or v_existing.file_name is distinct from v_name or v_existing.mime is distinct from p_mime
       or v_existing.size_bytes is distinct from p_size_bytes or v_existing.sha256 is distinct from v_sha then
      raise exception 'request_conflict' using errcode = 'PT409';
    end if;
    -- Review D1-3: no upload path for a row that no longer waits for one.
    return jsonb_build_object('fileId', v_existing.id, 'outcome', 'existing', 'status', v_existing.status,
      'rowVersion', v_existing.row_version,
      'objectPath', case when v_existing.status = 'pending_upload' then v_existing.object_path end);
  end if;

  if v_name = '' or v_name ~ '^[. ]+$'
     or p_mime is null or p_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
     or p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > authz.id_proof_max_bytes()
     or v_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;
  -- Review D1-5/D1-6: failed and removed rows do not count; own token.
  if (select count(*) from public.traveller_id_proofs f
      where f.traveller_id = v_traveller.id and f.status in ('pending_upload', 'stored')) >= 4 then
    raise exception 'id_proof_limit' using errcode = '55000';
  end if;

  v_path := v_deal.legal_entity_id::text || '/' || v_deal.id::text || '/' || v_traveller.id::text || '/' || v_id::text;
  insert into public.traveller_id_proofs
    (id, deal_id, legal_entity_id, traveller_id, traveller_seq, booking_version_id, request_id, consent_by, consent_at,
     object_path, file_name, mime, size_bytes, sha256, uploaded_by)
  values (v_id, v_deal.id, v_deal.legal_entity_id, v_traveller.id, v_traveller.seq,
    (authz.deal_current_version(p_deal_id)).id, p_request_id, (select auth.uid()), now(), v_path, v_name, p_mime,
    p_size_bytes, v_sha, (select auth.uid()));

  -- No file name in the audit record (it may carry a person's name).
  perform authz.write_audit('booking.id_proof_started', v_deal.legal_entity_id, v_deal.branch_id,
    'traveller_id_proof', v_id, null,
    jsonb_build_object('dealId', v_deal.id, 'fileId', v_id, 'travellerSeq', v_traveller.seq,
      'mime', p_mime, 'sizeBytes', p_size_bytes));
  return jsonb_build_object('fileId', v_id, 'outcome', 'created', 'status', 'pending_upload', 'rowVersion', 1,
    'objectPath', v_path);
end;
$$;

-- The signature of release 2: the body above, with the test of the name the form showed.
create or replace function public.traveller_id_proof_begin(
  p_deal_id uuid, p_seq integer, p_request_id uuid, p_consent boolean, p_file_name text, p_mime text,
  p_size_bytes integer, p_sha256 text, p_shown_name text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_traveller public.deal_travellers%rowtype;
  v_existing public.traveller_id_proofs%rowtype;
  v_name text := btrim(left(btrim(regexp_replace(coalesce(p_file_name, ''), '[^A-Za-z0-9._ -]', '_', 'g')), 120));
  v_sha text := lower(btrim(coalesce(p_sha256, '')));
  v_id uuid := gen_random_uuid();
  v_path text;
begin
  perform authz.refuse_removed_deal(p_deal_id);
  select * into v_deal from public.deals d where d.id = p_deal_id for no key update;
  if v_deal.id is null or not authz.can_edit_booking_draft(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.service_items_enabled() then
    raise exception 'service_items_disabled' using errcode = '55000';
  end if;
  if authz.deal_not_active(p_deal_id) then
    raise exception 'deal_not_active' using errcode = '55000';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_seq is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'seq';
  end if;
  -- DEC-39: the customer's consent to share this ID for this booking.
  if p_consent is distinct from true then
    raise exception 'consent_required' using errcode = '22023';
  end if;
  -- Review D3-1: FOR SHARE conflicts with the row lock of a rename or delete
  -- (deal_travellers_save): a save waits for this upload's commit, so its
  -- detach sees the new proof; a begin that waited for a save reads the row
  -- as saved (a deleted row is not_found).
  select * into v_traveller from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq for share;
  if v_traveller.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  -- The form names the passenger it showed.
  if p_shown_name is not null
     and authz.traveller_name_key(p_shown_name) is distinct from authz.traveller_name_key(v_traveller.full_name) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;

  select * into v_existing from public.traveller_id_proofs f
  where f.deal_id = p_deal_id and f.request_id = p_request_id;
  if v_existing.id is not null then
    if v_existing.uploaded_by is distinct from (select auth.uid()) or v_existing.traveller_id is distinct from v_traveller.id
       or v_existing.file_name is distinct from v_name or v_existing.mime is distinct from p_mime
       or v_existing.size_bytes is distinct from p_size_bytes or v_existing.sha256 is distinct from v_sha then
      raise exception 'request_conflict' using errcode = 'PT409';
    end if;
    -- Review D1-3: no upload path for a row that no longer waits for one.
    return jsonb_build_object('fileId', v_existing.id, 'outcome', 'existing', 'status', v_existing.status,
      'rowVersion', v_existing.row_version,
      'objectPath', case when v_existing.status = 'pending_upload' then v_existing.object_path end);
  end if;

  if v_name = '' or v_name ~ '^[. ]+$'
     or p_mime is null or p_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
     or p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > authz.id_proof_max_bytes()
     or v_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;
  -- Review D1-5/D1-6: failed and removed rows do not count; own token.
  if (select count(*) from public.traveller_id_proofs f
      where f.traveller_id = v_traveller.id and f.status in ('pending_upload', 'stored')) >= 4 then
    raise exception 'id_proof_limit' using errcode = '55000';
  end if;

  v_path := v_deal.legal_entity_id::text || '/' || v_deal.id::text || '/' || v_traveller.id::text || '/' || v_id::text;
  insert into public.traveller_id_proofs
    (id, deal_id, legal_entity_id, traveller_id, traveller_seq, booking_version_id, request_id, consent_by, consent_at,
     object_path, file_name, mime, size_bytes, sha256, uploaded_by)
  values (v_id, v_deal.id, v_deal.legal_entity_id, v_traveller.id, v_traveller.seq,
    (authz.deal_current_version(p_deal_id)).id, p_request_id, (select auth.uid()), now(), v_path, v_name, p_mime,
    p_size_bytes, v_sha, (select auth.uid()));

  -- No file name in the audit record (it may carry a person's name).
  perform authz.write_audit('booking.id_proof_started', v_deal.legal_entity_id, v_deal.branch_id,
    'traveller_id_proof', v_id, null,
    jsonb_build_object('dealId', v_deal.id, 'fileId', v_id, 'travellerSeq', v_traveller.seq,
      'mime', p_mime, 'sizeBytes', p_size_bytes));
  return jsonb_build_object('fileId', v_id, 'outcome', 'created', 'status', 'pending_upload', 'rowVersion', 1,
    'objectPath', v_path);
end;
$$;

-- From 20261120000100_b12_traveller_id_proof.sql:490-523.
create or replace function public.traveller_id_proof_remove(p_file_id uuid, p_expected_row_version integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal uuid := (select f.deal_id from public.traveller_id_proofs f where f.id = p_file_id);
  v_file public.traveller_id_proofs%rowtype;
  v_previous text;
begin
  perform authz.refuse_removed_deal(v_deal);
  perform 1 from public.deals d where d.id = v_deal for no key update;
  -- Review D3-2: FOR SHARE on the open draft conflicts with booking_confirm's
  -- FOR UPDATE, so a confirm either sees this removal in its readiness check
  -- or finishes first (a confirmed version is not re-checked).
  perform 1 from public.booking_versions v where v.deal_id = v_deal and v.status = 'draft' for share;
  select * into v_file from public.traveller_id_proofs f where f.id = p_file_id for update;
  if v_file.id is null or not authz.can_edit_booking_draft(v_file.deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_file.status = 'removed' then
    return jsonb_build_object('fileId', v_file.id, 'status', 'removed', 'rowVersion', v_file.row_version);
  end if;
  perform authz.require_row_version(p_expected_row_version, v_file.row_version);
  v_previous := v_file.status;

  update public.traveller_id_proofs f
  set status = 'removed', removed_reason = 'staff', removed_at = now(), removed_by = (select auth.uid())
  where f.id = v_file.id
  returning * into v_file;

  perform authz.write_audit('booking.id_proof_removed', v_file.legal_entity_id,
    (select d.branch_id from public.deals d where d.id = v_file.deal_id), 'traveller_id_proof', v_file.id, null,
    jsonb_build_object('dealId', v_file.deal_id, 'fileId', v_file.id, 'previousStatus', v_previous));
  return jsonb_build_object('fileId', v_file.id, 'status', 'removed', 'rowVersion', v_file.row_version);
end;
$$;

-- From 20261120000100_b12_traveller_id_proof.sql:297-309.
create or replace function authz.traveller_id_proofs_json(p_traveller uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'fileId', f.id, 'fileName', f.file_name, 'mime', f.mime, 'sizeBytes', f.size_bytes,
      'status', f.status, 'rowVersion', f.row_version,
      'uploadedByName', (select p.display_name from public.staff_profiles p where p.user_id = f.uploaded_by),
      'uploadedByYou', f.uploaded_by = (select auth.uid()),
      'consentByName', (select p.display_name from public.staff_profiles p where p.user_id = f.consent_by),
      'consentAt', f.consent_at,
      'createdAt', f.created_at, 'storedAt', f.stored_at) order by f.created_at, f.id), '[]'::jsonb)
  from public.traveller_id_proofs f
  where f.traveller_id = p_traveller and f.status in ('pending_upload', 'stored')
$$;

-- From 20261214000200_dc_contact_tick_readiness.sql:52-163.
create or replace function authz.booking_issues(p_version uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  select case when v.service_type = 'package' then array_remove(array[
    -- B1.1 revision: a revision does not need the trigger stage (tasks exist already).
    case when v.revises_version_id is null and not authz.deal_in_trigger_stage(d.id) then 'stage_not_confirmed' end,
    case when not exists (select 1 from public.service_item_facts f where f.booking_version_id = v.id) then 'no_services' end,
    case when cardinality(authz.service_item_invalid_nos(v.id)) > 0 then 'service_facts_invalid' end,
    -- B1.1: customer and billing.
    case when not exists (select 1 from public.booking_version_contacts c where c.booking_version_id = v.id)
      then 'contact_missing' end,
    -- DC (20261214000200): the contact tick code removed (no contact tick before Book now).
    case when not exists (select 1 from public.customer_billing_profiles b where b.deal_id = d.id) then 'billing_missing' end,
    -- Booking form: a GST-registered business needs its GSTIN; an
    -- unregistered one does not (its reason is checked below). Profiles saved
    -- before the booking form keep today's rule (business without GSTIN).
    case when 'gstin_missing' = any (authz.bf_billing_codes(d.id, v.id)) then 'gstin_missing' end,
    -- B1.1: trip.
    case when v.trip_destination is null or v.trip_scope is null or v.trip_start is null or v.trip_end is null
      then 'trip_missing' end,
    case when authz.version_travellers_needed(v.id) > 0
          and not exists (select 1 from public.deal_travellers t where t.deal_id = d.id) then 'traveller_missing' end,
    case when exists (select 1 from public.deal_travellers t where t.deal_id = d.id)
          and (select count(*) from public.deal_travellers t where t.deal_id = d.id) < authz.version_travellers_needed(v.id)
          then 'traveller_count_mismatch' end,
    -- B1.1: travellers, participation, identity.
    -- Booking reliability B2-1 (20261210000100): a saved date of birth counts as the age source.
    case when authz.child_age_missing(d.id) then 'child_age_missing' end,
    case when cardinality(authz.b11_participation_missing_nos(v.id)) > 0 then 'participation_missing' end,
    case when cardinality(authz.b11_identity_missing_seqs(v.id)) > 0 then 'identity_missing' end,
    -- B1.2 (DEC-38): every adult traveller needs a stored identity proof; drafts
    -- only (first and revision drafts), so confirmed versions are not re-checked.
    -- Accounts phase (20261203000100): a flight-only version needs no ID proof.
    case when v.status = 'draft' and not authz.version_flight_only(v.id) and exists (
           select 1 from public.deal_travellers t
           where t.deal_id = d.id and t.traveller_type = 'adult'
             and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored'))
      then 'id_proof_missing' end,
    case when not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
      then 'missing_selling_total' end,
    -- B1.1: payment plan (DEC-29).
    case when not exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
      then 'plan_missing' end,
    case when exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
          and exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
          and (select sum(p.amount_paise) from public.booking_version_instalments p where p.booking_version_id = v.id)
              <> (select c.selling_total_paise from public.booking_version_commercials c where c.version_id = v.id)
      then 'plan_total_mismatch' end,
    -- Package versions need the customer's acceptance message itself (contract section 5.1 and 9; review E5).
    case when v.revises_version_id is null and not exists (select 1 from public.booking_evidence e
                          where e.version_id = v.id and e.kind = 'acceptance_message' and e.status = 'stored')
          -- B1.2: a draft converted from an accepted quotation carries the customer's written acceptance.
          and not authz.booking_quote_acceptance_ok(v.id)
      then 'missing_acceptance_proof' end,
    -- B1.2 (freeze part 2 section 2.8/2.9): money or material facts changed since conversion.
    case when authz.booking_quote_change(v.id) = 'stale' or authz.booking_quote_party_stale(v.id) then 'quote_acceptance_stale' end,
    -- B1.1 revision (Stage 3 section 8.2).
    -- Review R1: a class is valid only for the changes it was recorded for and
    -- only when the live changes allow it (any later change needs a new class).
    -- Accounts phase 3 (20261205000640): a change version's class is set by booking_change_submit.
    case when v.revises_version_id is not null and v.change_request_id is null
          and (v.change_class is null
               or v.changed_fields is distinct from authz.revision_changed_fields(v.id)
               or not (v.change_class = any (authz.revision_allowed_classes(authz.revision_changed_fields(v.id)))))
      then 'revision_class_missing' end,
    -- Accounts phase 3 (20261205000640): a change version needs no fresh customer acceptance (Q7).
    case when v.revises_version_id is not null and v.change_request_id is null and v.change_class = 'customer_material'
          and not exists (select 1 from public.booking_evidence e
                          where e.version_id = v.id and e.kind = 'acceptance_message' and e.status = 'stored')
      then 'customer_acceptance_required' end,
    case when v.revises_version_id is not null and cardinality(authz.revision_changed_fields(v.id)) = 0 then 'no_changes' end,
    -- Accounts phase 3 (20261205000640): a change version's base stays approved (checked by the change flow).
    case when v.revises_version_id is not null and v.change_request_id is null and not exists (
           select 1 from public.booking_versions b
           join public.accounts_booking_reviews rv on rv.booking_version_id = b.id and rv.status = 'returned'
           where b.id = v.revises_version_id and b.status = 'confirmed')
      then 'base_no_longer_returned' end,
    case when exists (select 1 from public.booking_evidence e where e.version_id = v.id and e.status = 'pending_upload')
      then 'evidence_upload_incomplete' end,
    case when not d.is_synthetic
      and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours')
      then 'source_not_recently_verified' end,
    case when authz.booking_gate_issue(d.id) = 'booking_disabled' then 'booking_disabled' end,
    case when authz.booking_gate_issue(d.id) = 'environment_unset' then 'environment_unset' end
  ], null)
  -- Booking form (20261124000120): Bill To and form checks.
  || array_remove(array_remove(authz.bf_billing_codes(d.id, v.id), 'gstin_missing'), 'billing_missing')
  || authz.bf_form_codes(v.id)
  else array_remove(array[
    case when v.hotel_name is null then 'missing_hotel_name' end,
    case when v.city is null then 'missing_city' end,
    case when v.check_in is null or v.check_out is null then 'missing_dates' end,
    case when v.check_out <= v.check_in then 'check_out_not_after_check_in' end,
    case when v.rooms is null then 'missing_rooms' end,
    case when v.adults is null then 'missing_travellers' end,
    case when v.purchase_budget_paise is null then 'missing_purchase_budget' end,
    case when not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
      then 'missing_selling_total' end,
    case when not exists (select 1 from public.booking_evidence e where e.version_id = v.id and e.status = 'stored')
      then 'missing_acceptance_proof' end,
    case when exists (select 1 from public.booking_evidence e where e.version_id = v.id and e.status = 'pending_upload')
      then 'evidence_upload_incomplete' end,
    -- STALE_SYNC_HOURS_PROPOSED = 24
    case when not d.is_synthetic
      and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours')
      then 'source_not_recently_verified' end,
    case when authz.booking_gate_issue(d.id) = 'booking_disabled' then 'booking_disabled' end,
    case when authz.booking_gate_issue(d.id) = 'environment_unset' then 'environment_unset' end
  ], null) end
  from public.booking_versions v
  join public.deals d on d.id = v.deal_id
  where v.id = p_version
$$;

-- From 20261214000200_dc_contact_tick_readiness.sql:169-434.
create or replace function public.intake_checklist(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ver public.booking_versions;
  v_items jsonb := '[]'::jsonb;
  v_needed integer := 0;
  v_travellers integer := 0;
  v_nos integer[];
  v_seqs integer[];
  v_text text;
  v_contact public.booking_version_contacts;
  v_billing public.customer_billing_profiles;
  v_total bigint;
  v_plan bigint;
  v_commercial boolean;
  v_form text[];  -- booking form
begin
  -- Booking readers who hold no department role (review E1).
  if p_deal_id is null or not authz.can_read_service_rows(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_ver := authz.deal_current_version(p_deal_id);
  if v_ver.service_type is distinct from 'package' then
    v_ver := null;
  end if;

  -- B1.1 revision: a revision needs neither the trigger stage nor (for
  -- format-only and internal-only changes) a new acceptance message.
  if v_ver.revises_version_id is null and not authz.deal_in_trigger_stage(p_deal_id) then
    v_items := v_items || jsonb_build_object('code', 'stage_not_confirmed', 'blocking', true, 'owner', 'bitrix', 'itemNos', '[]'::jsonb);
  end if;
  if v_ver.id is null or not exists (select 1 from public.service_item_facts f where f.booking_version_id = v_ver.id) then
    v_items := v_items || jsonb_build_object('code', 'no_services', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  -- B1.1: customer, billing and trip.
  select * into v_billing from public.customer_billing_profiles b where b.deal_id = p_deal_id;
  if v_ver.id is not null then
    select * into v_contact from public.booking_version_contacts c where c.booking_version_id = v_ver.id;
    if v_contact.booking_version_id is null then
      v_items := v_items || jsonb_build_object('code', 'contact_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    -- DC (20261214000200): the contact tick code removed (no contact tick before Book now).
    end if;
    if v_billing.deal_id is null then
      v_items := v_items || jsonb_build_object('code', 'billing_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    -- Booking form: Bill To codes (gstin_missing keeps today's rule for profiles saved before it).
    v_items := v_items || coalesce((
      select jsonb_agg(jsonb_build_object('code', x, 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb) order by n)
      from unnest(authz.bf_billing_codes(p_deal_id, v_ver.id)) with ordinality as u(x, n)
      where x <> 'billing_missing'), '[]'::jsonb);
    if v_ver.trip_destination is null or v_ver.trip_scope is null or v_ver.trip_start is null or v_ver.trip_end is null then
      v_items := v_items || jsonb_build_object('code', 'trip_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
  end if;
  if v_ver.id is not null and (v_ver.revises_version_id is null or v_ver.change_class = 'customer_material') and not exists (
       select 1 from public.booking_evidence e
       where e.version_id = v_ver.id and e.kind = 'acceptance_message' and e.status = 'stored')
     -- B1.2: a draft converted from an accepted quotation carries the customer's written acceptance.
     and not (v_ver.revises_version_id is null and authz.booking_quote_acceptance_ok(v_ver.id)) then
    v_items := v_items || jsonb_build_object('code', 'acceptance_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  if v_ver.revises_version_id is not null then
    if cardinality(authz.revision_changed_fields(v_ver.id)) = 0 then
      v_items := v_items || jsonb_build_object('code', 'no_changes', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    elsif v_ver.change_class is null or v_ver.changed_fields is distinct from authz.revision_changed_fields(v_ver.id)
          or not (v_ver.change_class = any (authz.revision_allowed_classes(authz.revision_changed_fields(v_ver.id)))) then
      -- Review R1: missing, stale or no longer allowed.
      v_items := v_items || jsonb_build_object('code', 'revision_class_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
  end if;
  if v_ver.id is not null then
    v_needed := authz.version_travellers_needed(v_ver.id);
  end if;
  select count(*) into v_travellers from public.deal_travellers t where t.deal_id = p_deal_id;
  if v_travellers < v_needed then
    v_items := v_items || jsonb_build_object('code', 'traveller_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  if exists (select 1 from public.deal_travellers t where t.deal_id = p_deal_id and btrim(t.full_name, E' \t\r\n') = '') then
    v_items := v_items || jsonb_build_object('code', 'traveller_name_incomplete', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  -- B1.1: child ages.
  -- Booking reliability B2-1 (20261210000100): a saved date of birth counts as the age source.
  v_seqs := authz.child_age_missing_seqs(p_deal_id);
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'child_age_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  -- B1.2 (DEC-38): travellers without a stored identity proof. Adults block
  -- submission; children and infants are a warning. Package drafts only (a
  -- confirmed version is not re-checked).
  -- Accounts phase (20261203000100): neither the adult block nor the child
  -- warning on a flight-only version (AL2).
  if v_ver.status = 'draft' and not authz.version_flight_only(v_ver.id) then
  select coalesce(array_agg(t.seq order by t.seq), '{}'::integer[]) into v_seqs
  from public.deal_travellers t
  where t.deal_id = p_deal_id and t.traveller_type = 'adult'
    and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored');
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'id_proof_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  select coalesce(array_agg(t.seq order by t.seq), '{}'::integer[]) into v_seqs
  from public.deal_travellers t
  where t.deal_id = p_deal_id and t.traveller_type in ('child', 'infant')
    and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored');
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'id_proof_missing_child', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  end if;
  -- B1.2 0600: values taken from Bitrix and not yet checked (warning only).
  -- Batch 2 (F.2 item 4): kept still counts until a genuine check.
  if v_ver.id is not null and v_ver.status = 'draft' and exists (
       select 1 from public.prefill_marks m
       where m.target_kind = 'booking_version' and m.target_id = v_ver.id and m.state in ('from_bitrix', 'kept')) then
    v_items := v_items || jsonb_build_object('code', 'prefill_unchecked', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'fields', (select jsonb_agg(m.field_code order by m.field_code) from public.prefill_marks m
                 where m.target_kind = 'booking_version' and m.target_id = v_ver.id and m.state in ('from_bitrix', 'kept')));
  end if;
  -- B1.2 (freeze part 2 section 2.8/2.9): changes since the quotation was converted.
  if v_ver.id is not null then
    if authz.booking_quote_change(v_ver.id) = 'stale' then
      v_items := v_items || jsonb_build_object('code', 'quote_acceptance_stale', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    elsif authz.booking_quote_change(v_ver.id) = 'details' then
      v_items := v_items || jsonb_build_object('code', 'quote_details_changed', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    -- Review E5-6: named travellers differ from the accepted party (warning while typing;
    -- readiness blocks with quote_acceptance_stale).
    if authz.booking_quote_party_stale(v_ver.id) then
      v_items := v_items || jsonb_build_object('code', 'quote_party_differs', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
  end if;
  if v_ver.id is not null then
    v_nos := authz.service_item_invalid_nos(v_ver.id);
    if cardinality(v_nos) > 0 then
      v_items := v_items || jsonb_build_object('code', 'service_facts_invalid', 'blocking', true, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    -- B1.1: participation and identity.
    v_nos := authz.b11_participation_missing_nos(v_ver.id);
    if cardinality(v_nos) > 0 then
      v_items := v_items || jsonb_build_object('code', 'participation_missing', 'blocking', true, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    v_seqs := authz.b11_identity_missing_seqs(v_ver.id);
    if cardinality(v_seqs) > 0 then
      v_items := v_items || jsonb_build_object('code', 'identity_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
        'travellerSeqs', to_jsonb(v_seqs));
    end if;
    -- B1.1: selling total and plan.
    select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = v_ver.id;
    select sum(p.amount_paise) into v_plan from public.booking_version_instalments p where p.booking_version_id = v_ver.id;
    -- Review A3: without commercial scope the codes read "ask the owner".
    v_commercial := authz.can_read_deal_commercial(p_deal_id);
    if v_total is null then
      v_items := v_items || jsonb_build_object('code', case when v_commercial then 'selling_total_missing' else 'selling_total_ask_owner' end,
        'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    if v_plan is null or (v_total is not null and v_plan <> v_total) then
      v_items := v_items || jsonb_build_object('code', case when not v_commercial then 'plan_ask_owner'
                                                            when v_plan is null then 'plan_missing' else 'plan_total_mismatch' end,
        'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    -- Booking form (20261124000120): party, prices, hotel nights and service dates.
    v_form := authz.bf_form_codes(v_ver.id);
    if not v_commercial then
      v_form := array_replace(array_replace(array_replace(v_form, 'price_missing', 'prices_ask_owner'),
        'price_count_mismatch', 'prices_ask_owner'), 'price_below_purchase', 'prices_ask_owner');
    end if;
    v_items := v_items || coalesce((
      select jsonb_agg(jsonb_build_object('code', x, 'blocking', true, 'owner', 'sales',
          'itemNos', case x when 'hotel_outside_trip' then to_jsonb(authz.bf_hotel_outside_nos(v_ver.id))
                            when 'service_dates_outside_trip' then to_jsonb(authz.bf_dates_outside_nos(v_ver.id))
                            -- BF2
                            when 'flight_screenshot_missing' then to_jsonb(authz.bf2_screenshot_missing_nos(v_ver.id))
                            else '[]'::jsonb end) order by n)
      from (select x, min(n) as n from unnest(v_form) with ordinality as u(x, n) group by x) s), '[]'::jsonb);
    -- An item whose dates fall more than a day outside the trip dates (when
    -- set), else outside the other items' dates.
    with d as (
      select i.item_no, authz.sf_date(x.d) as day
      from public.service_item_facts f
      join public.service_items i on i.id = f.service_item_id
      cross join lateral (
        select f.facts -> 'checkIn' as d union all select f.facts -> 'checkOut'
        union all select f.facts -> 'date'
        union all select s -> 'date' from jsonb_array_elements(
          case when jsonb_typeof(f.facts -> 'segments') = 'array' then f.facts -> 'segments' else '[]'::jsonb end) s
      ) x
      where f.booking_version_id = v_ver.id and authz.sf_date(x.d) is not null
    )
    select coalesce(array_agg(distinct a.item_no order by a.item_no), '{}'::integer[]) into v_nos
    from d a
    where case when v_ver.trip_start is not null and v_ver.trip_end is not null
      then a.day < v_ver.trip_start - 1 or a.day > v_ver.trip_end + 1
      else exists (select 1 from d b where b.item_no <> a.item_no)
        and (a.day < (select min(b.day) from d b where b.item_no <> a.item_no) - 1
          or a.day > (select max(b.day) from d b where b.item_no <> a.item_no) + 1) end;
    -- Booking form: form-rules-2 drafts block instead (service_dates_outside_trip).
    if cardinality(v_nos) > 0 and v_ver.form_rules = 1 then
      v_items := v_items || jsonb_build_object('code', 'dates_outside_trip', 'blocking', false, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    select coalesce(array_agg(i.item_no order by i.item_no), '{}'::integer[]) into v_nos
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    where f.booking_version_id = v_ver.id and f.purchase_budget_paise = 0;
    -- BF2 (owner decision D2): booking-form drafts take the budget from the
    -- estimate (no estimate = no budget), so the warning stays for older drafts only.
    if cardinality(v_nos) > 0 and v_ver.form_rules = 1 then
      v_items := v_items || jsonb_build_object('code', 'budget_missing', 'blocking', false, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    -- B1.1 warnings.
    select coalesce(array_agg(i.item_no order by i.item_no), '{}'::integer[]) into v_nos
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    where f.booking_version_id = v_ver.id
      and authz.service_item_travellers_needed(i.service_type, f.facts) > 0
      and cardinality(authz.item_participant_seqs(i.id, v_ver.id)) > 0
      and cardinality(authz.item_participant_seqs(i.id, v_ver.id)) <> authz.service_item_travellers_needed(i.service_type, f.facts);
    if cardinality(v_nos) > 0 then
      v_items := v_items || jsonb_build_object('code', 'participation_count_mismatch', 'blocking', false, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    select coalesce(array_agg(s order by s), '{}'::integer[]) into v_seqs
    from unnest(authz.b11_identity_needed_seqs(v_ver.id)) s
    where not exists (select 1 from authz.b11_identity_row(v_ver.id, s) r
                      where r.passport_number is not null and r.passport_expiry is not null);
    if cardinality(v_seqs) > 0 then
      v_items := v_items || jsonb_build_object('code', 'passport_details_later', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb,
        'travellerSeqs', to_jsonb(v_seqs));
    end if;
    if v_ver.trip_end is not null then
      select coalesce(array_agg(s order by s), '{}'::integer[]) into v_seqs
      from unnest(authz.b11_identity_needed_seqs(v_ver.id)) s
      where exists (select 1 from authz.b11_identity_row(v_ver.id, s) r where r.passport_expiry <= v_ver.trip_end);
      if cardinality(v_seqs) > 0 then
        v_items := v_items || jsonb_build_object('code', 'passport_expiry_before_trip_end', 'blocking', false, 'owner', 'sales',
          'itemNos', '[]'::jsonb, 'travellerSeqs', to_jsonb(v_seqs));
      end if;
    end if;
    if not authz.visa_passport_tasks_enabled() then
      select coalesce(array_agg(i.item_no order by i.item_no), '{}'::integer[]) into v_nos
      from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
      where f.booking_version_id = v_ver.id and i.service_type in ('visa', 'passport');
      if cardinality(v_nos) > 0 then
        v_items := v_items || jsonb_build_object('code', 'visa_waiting_for_launch', 'blocking', false, 'owner', 'admin', 'itemNos', to_jsonb(v_nos));
      end if;
    end if;
    if v_billing.deal_id is not null and v_billing.status <> 'verified' then
      v_items := v_items || jsonb_build_object('code', 'billing_unverified', 'blocking', false, 'owner', 'accounts', 'itemNos', '[]'::jsonb);
    end if;
    select string_agg(coalesce(f.facts ->> 'notes', '') || ' ' || coalesce(f.facts ->> 'specialRequests', '')
      || ' ' || coalesce(f.facts ->> 'inclusions', ''), ' ') into v_text
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    -- B1.1: a sold visa/passport item's own notes do not count as a mention.
    where f.booking_version_id = v_ver.id and i.service_type not in ('visa', 'passport');
  end if;
  v_text := coalesce(v_text, '') || ' ' || coalesce((select d.title from public.deals d where d.id = p_deal_id), '');
  if v_text ~* '\m(visa|passport|train)\M'
     and not (v_text !~* '\mtrain\M' and v_ver.id is not null and exists (
       select 1 from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
       where f.booking_version_id = v_ver.id and i.service_type in ('visa', 'passport'))) then
    v_items := v_items || jsonb_build_object('code', 'visa_mentioned', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'items', v_items,
    'canConfirm', coalesce(v_ver.status = 'draft', false) and authz.can_confirm_booking(p_deal_id)
      and not exists (select 1 from jsonb_array_elements(v_items) e where (e ->> 'blocking')::boolean));
end;
$$;

-- From 20261203000100_phase0_flight_id_rule.sql:602-636.
create or replace function public.traveller_id_proofs_for_task(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  -- Review D3-4: nothing for a Deal removed by the sync.
  if v_task.id is null
     or exists (select 1 from public.deals d where d.id = v_task.deal_id and d.removed_at is not null)
     or not coalesce(
       (v_task.assignee_user_id = (select auth.uid()) and authz.holds_active_role(v_task.department, v_task.legal_entity_id))
       or authz.is_branch_sales_manager(v_task.deal_id), false) then
    return null;
  end if;
  return jsonb_build_object(
    'taskId', v_task.id,
    -- Accounts phase (20261203000100): false when the task's current version is flight-only.
    'idProofRequired', not authz.version_flight_only(authz.task_current_version(v_task.id)),
    'travellers', coalesce((
      select jsonb_agg(jsonb_build_object(
          'seq', t.seq, 'fullName', t.full_name, 'type', t.traveller_type,
          'idProofs', coalesce((
            select jsonb_agg(jsonb_build_object('fileId', f.id, 'fileName', f.file_name, 'mime', f.mime,
                'sizeBytes', f.size_bytes, 'storedAt', f.stored_at) order by f.created_at, f.id)
            from public.traveller_id_proofs f
            where f.traveller_id = t.id and f.status = 'stored'), '[]'::jsonb)) order by t.seq)
      from public.deal_travellers t
      where t.deal_id = v_task.deal_id
        and t.seq = any (authz.item_participant_seqs(v_task.service_item_id, authz.task_current_version(v_task.id)))),
      '[]'::jsonb));
end;
$$;

-- From 20261120000100_b12_traveller_id_proof.sql:593-615.
create or replace function public.traveller_id_proofs_for_deal(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_deal_id is null or authz.id_proof_viewer_role(p_deal_id) is null
     or exists (select 1 from public.deals d where d.id = p_deal_id and d.removed_at is not null) then
    return null;
  end if;
  return jsonb_build_object(
    'dealId', p_deal_id,
    'travellers', coalesce((
      select jsonb_agg(jsonb_build_object(
          'seq', t.seq, 'fullName', t.full_name, 'type', t.traveller_type,
          'idProofs', coalesce((
            select jsonb_agg(jsonb_build_object('fileId', f.id, 'fileName', f.file_name, 'mime', f.mime,
                'sizeBytes', f.size_bytes, 'storedAt', f.stored_at) order by f.created_at, f.id)
            from public.traveller_id_proofs f
            where f.traveller_id = t.id and f.status = 'stored'), '[]'::jsonb)) order by t.seq)
      from public.deal_travellers t where t.deal_id = p_deal_id), '[]'::jsonb));
end;
$$;

-- From 20261121000110_deal_documents_read.sql:95-186.
create or replace function public.deal_documents_list(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_id_proofs boolean;
  v_booking boolean;
  v_files jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id and d.removed_at is null;
  -- Echo M1: only a Deal the caller can open under the deals read policy.
  if v_deal.id is null or not authz.deal_row_visible(v_deal.id) then
    return jsonb_build_object('files', '[]'::jsonb);
  end if;
  -- Deal-level predicates are evaluated once per Deal.
  v_id_proofs := authz.id_proof_viewer_role(v_deal.id) is not null;
  v_booking := coalesce(authz.can_read_booking_evidence(v_deal.id), false);

  with quotes as (
    select q.id, q.reference from public.quotations q
    where (q.deal_id = v_deal.id or (q.deal_id is null and q.linked_deal_id = v_deal.id))
  ), editable_quotes as (
    select q.id, q.reference from quotes q where authz.quotation_can_edit(q.id)
  ), docs as (
    select doc.id from public.itinerary_documents doc
    where doc.deal_id = v_deal.id
       or (doc.deal_id is null and doc.quotation_id in (select q.id from quotes q))
  ), editable_docs as (
    select doc.id from docs doc where authz.itinerary_can_edit(doc.id)
  ), tasks as (
    select t.id, t.department from public.fulfilment_tasks t where t.deal_id = v_deal.id
  ), purchase_tasks as (
    select t.id from tasks t where authz.can_read_purchase_workspace(t.id)
  ), department_tasks as (
    select t.id, t.department from tasks t where authz.can_read_department_task(t.id)
  ), files as (
    select 'id_proof'::text as kind, f.id, f.file_name as file_name, f.mime, coalesce(f.stored_at, f.created_at) as uploaded_at,
           jsonb_build_object('travellerSeq',
             coalesce((select t.seq from public.deal_travellers t where t.id = f.traveller_id), f.traveller_seq)) as context
    from public.traveller_id_proofs f
    where v_id_proofs and f.legal_entity_id = v_deal.legal_entity_id and f.deal_id = v_deal.id and f.status = 'stored'
    union all
    select 'booking_file', e.id, e.file_name, e.mime, coalesce(e.stored_at, e.created_at),
           jsonb_build_object('versionNo', (select v.version_no from public.booking_versions v where v.id = e.version_id),
                              'evidenceKind', e.kind)
    from public.booking_evidence e
    where v_booking and e.deal_id = v_deal.id and e.status = 'stored'
    union all
    select 'quotation_acceptance', e.id, e.file_name, e.mime, coalesce(e.stored_at, e.created_at),
           jsonb_build_object('quotationReference', q.reference,
                              'versionNo', (select v.version_no from public.quotation_versions v where v.id = e.quotation_version_id),
                              'evidenceKind', e.kind)
    from editable_quotes q
    join public.quotation_evidence e on e.quotation_id = q.id
    where e.status = 'stored'
    union all
    select 'itinerary_source', s.id, s.file_name, s.mime, coalesce(s.stored_at, s.created_at),
           jsonb_build_object('documentId', s.document_id)
    from editable_docs doc
    join public.itinerary_source_files s on s.document_id = doc.id
    where s.status = 'stored'
    union all
    -- Same generated name as itinerary_rendered_authorize_download.
    select 'itinerary_pdf', r.id,
           'itinerary-' || r.kind || '-' || to_char(r.created_at at time zone 'Asia/Kolkata', 'YYYYMMDD') || '.pdf',
           'application/pdf', r.created_at,
           jsonb_build_object('pdfKind', r.kind, 'documentId', r.document_id)
    from editable_docs doc
    join public.itinerary_rendered_documents r on r.document_id = doc.id
    union all
    select 'purchase_file', e.id, e.file_name, e.mime, coalesce(e.stored_at, e.created_at),
           jsonb_build_object('department', 'purchase', 'fileKind', e.kind)
    from purchase_tasks t
    join public.purchase_evidence e on e.task_id = t.id
    where e.status = 'stored'
    union all
    select 'department_file', e.id, e.file_name, e.mime, coalesce(e.stored_at, e.created_at),
           jsonb_build_object('department', t.department, 'fileKind', e.kind)
    from department_tasks t
    join public.department_evidence e on e.task_id = t.id
    where e.status = 'stored'
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind', f.kind, 'id', f.id, 'fileName', f.file_name, 'mime', f.mime,
                                               'uploadedAt', f.uploaded_at, 'context', f.context)
                            order by f.uploaded_at desc, f.kind, f.id), '[]'::jsonb)
  into v_files
  from files f;
  return jsonb_build_object('files', v_files);
end;
$$;

-- From 20261120000100_b12_traveller_id_proof.sql:528-550.
create or replace function public.traveller_id_proof_authorize_download(p_file_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_file public.traveller_id_proofs%rowtype;
  v_role text;
begin
  select * into v_file from public.traveller_id_proofs f where f.id = p_file_id;
  perform authz.refuse_removed_deal(v_file.deal_id);
  v_role := authz.id_proof_viewer_role(v_file.deal_id);
  if v_file.id is null or v_role is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_file.status <> 'stored' then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.write_audit('booking.id_proof_viewed', v_file.legal_entity_id,
    (select d.branch_id from public.deals d where d.id = v_file.deal_id), 'traveller_id_proof', v_file.id, null,
    jsonb_build_object('dealId', v_file.deal_id, 'fileId', v_file.id, 'travellerSeq',
      coalesce((select t.seq from public.deal_travellers t where t.id = v_file.traveller_id), v_file.traveller_seq),
      'viewerRole', v_role));
  return jsonb_build_object('objectPath', v_file.object_path, 'fileName', v_file.file_name, 'mime', v_file.mime);
end;
$$;

-- From 20261120000700_b12_id_proof_bitrix_copy.sql:252-316.
create or replace function public.bitrix_id_proof_copy_claim(p_limit integer, p_lease_seconds integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_out jsonb := '[]'::jsonb;
  v_token uuid;
  v_deals uuid[] := '{}';
  r record;
begin
  if p_limit is null or p_limit not between 1 and 20 or p_lease_seconds is null or p_lease_seconds not between 30 and 900 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'limit';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bitrix_id_proof_copy_claim', 0));
  for r in
    select j.id, j.deal_id, j.status, p.status as proof_status, d.removed_at, c.id as cfg_id
    from public.bitrix_id_proof_copy_jobs j
    join public.traveller_id_proofs p on p.id = j.id_proof_id
    join public.deals d on d.id = j.deal_id
    left join public.integration_intake_config c
      on c.portal_member_id = j.source_portal and c.enabled and c.bitrix_id_proof_copy
    where j.status in ('pending', 'unknown') and j.next_attempt_at <= now()
      and (j.locked_until is null or j.locked_until < now())
      -- No other job of the same Deal in flight.
      and not exists (
        select 1 from public.bitrix_id_proof_copy_jobs o
        where o.deal_id = j.deal_id and o.id <> j.id
          and ((o.locked_until is not null and o.locked_until >= now())
               or (o.status = 'unknown' and j.status = 'pending')))
    order by (j.status = 'unknown') desc, j.next_attempt_at, j.id
    limit 200
    for update of j skip locked
  loop
    exit when jsonb_array_length(v_out) >= p_limit;
    if r.cfg_id is null then
      continue;  -- switch off: leave the job as it is
    end if;
    if r.deal_id = any (v_deals) then
      continue;  -- one job per Deal per claim
    end if;
    if r.proof_status <> 'stored' or r.removed_at is not null then
      if r.status = 'pending' then
        update public.bitrix_id_proof_copy_jobs j
        set status = 'cancelled', last_error_code = case when r.removed_at is not null then 'deal_removed' else 'proof_removed' end,
            updated_at = now()
        where j.id = r.id;
        continue;
      end if;
    end if;
    v_deals := v_deals || r.deal_id;
    v_token := gen_random_uuid();
    update public.bitrix_id_proof_copy_jobs j
    set lease_token = v_token, locked_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
    where j.id = r.id;
    v_out := v_out || (
      select jsonb_build_object('jobId', j.id, 'leaseToken', v_token,
        'mode', case when j.status = 'unknown' then 'verify' else 'send' end,
        'bitrixDealId', j.source_deal_id::text, 'objectPath', p.object_path, 'mime', p.mime, 'sizeBytes', p.size_bytes,
        'sha256', j.file_sha256,
        'travellerSeq', p.traveller_seq, 'priorFileIds', to_jsonb(coalesce(j.prior_file_ids, '{}'::bigint[])),
        'attempts', j.attempts)
      from public.bitrix_id_proof_copy_jobs j join public.traveller_id_proofs p on p.id = j.id_proof_id
      where j.id = r.id);
  end loop;
  return v_out;
end;
$$;

-- ===========================================================================
-- 5. Moved work: the functions of 20261228000600
-- ===========================================================================

-- From 20261227000100_b1r1_task_move.sql:105-199.
create or replace function public.purchase_task_reassign(p_task_id uuid, p_expected_assignee uuid, p_to_user_id uuid, p_reason text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_from uuid;
  v_uid uuid := (select auth.uid());
  -- B1R1 (20261227000100): the reason, trimmed of spaces, tabs and line breaks.
  v_reason text := nullif(btrim(coalesce(p_reason, ''), E' \t\r\n'), '');
  v_finished boolean;  -- B1R1 (20261227000100)
begin
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for update;
  if v_task.id is null or not authz.can_manage_purchase_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Flight build (20261201000110): flight groups move through flight_group_reassign.
  if v_task.department = 'flight' then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.deployment_environment() = 'unset' then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  if p_to_user_id is null or p_expected_assignee is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- B1R1 (20261227000100): booked Purchase work and completed Visa work move with a
  -- reason; work in progress moves as before, the reason optional.
  v_finished := (v_task.department = 'purchase' and v_task.status = 'supplier_confirmed')
                or (v_task.department = 'visa' and v_task.status = 'completed');
  if v_task.status <> 'in_progress' and not v_finished then
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  if v_finished and v_task.closed_state is not null then
    raise exception 'not_ready' using errcode = '55000', hint = 'task_closed';
  end if;
  if (v_finished and v_reason is null) or (v_reason is not null and length(v_reason) not between 10 and 300) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;
  -- B1R1 (20261227000100): a repeat of a committed move answers existing, in every state that can move.
  if v_task.assignee_user_id = p_to_user_id then
    return jsonb_build_object('taskId', v_task.id, 'outcome', 'existing');
  end if;
  if v_task.assignee_user_id is distinct from p_expected_assignee then
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  -- Batch 6: the new assignee holds the active role of the task's department
  -- (for a Purchase task the same rule as authz.is_active_purchase_person).
  if not authz.is_active_department_person(p_to_user_id, v_task.legal_entity_id, v_task.department) then
    raise exception 'invalid_input' using errcode = '22023';
  end if;

  v_from := v_task.assignee_user_id;
  perform set_config('authz.task_transition', 'reassign', true);
  update public.fulfilment_tasks t set assignee_user_id = p_to_user_id, updated_at = now() where t.id = v_task.id;
  perform set_config('authz.task_transition', '', true);
  -- Batch 6: the Deal assignment follows the task's department (kind
  -- 'purchase', 'flight' or 'visa', as purchase_task_claim, flight_task_claim
  -- and visa_task_claim record it). A Purchase task keeps the previous call.
  if not v_finished then  -- B1R1 (20261227000100)
    if v_task.department = 'purchase' then
      perform authz.end_purchase_assignment(v_task.deal_id, v_from);
    else
      -- The previous assignee's assignment of this department ends unless they
      -- still hold another in-progress task of the same department on the Deal.
      update public.deal_assignments a set ended_at = now()
      where a.deal_id = v_task.deal_id and a.user_id = v_from and a.assignment_kind = v_task.department
        and a.ended_at is null
        and not exists (
          select 1 from public.fulfilment_tasks t
          where t.deal_id = v_task.deal_id and t.assignee_user_id = v_from and t.status = 'in_progress'
            and t.department = v_task.department
        );
    end if;
  else
    -- B1R1 (20261227000100): for booked or finished work the previous holder's assignment
    -- ends when they hold no open task of this department on the Deal.
    update public.deal_assignments a set ended_at = now()
    where a.deal_id = v_task.deal_id and a.user_id = v_from and a.assignment_kind = v_task.department
      and a.ended_at is null
      and not exists (
        select 1 from public.fulfilment_tasks t
        where t.deal_id = v_task.deal_id and t.assignee_user_id = v_from and t.department = v_task.department
          and t.closed_state is null and t.status in ('in_progress', 'supplier_confirmed', 'completed'));
  end if;
  insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
  values (v_task.deal_id, v_task.legal_entity_id, p_to_user_id, v_task.department, v_uid)
  on conflict (deal_id, user_id, assignment_kind) where ended_at is null do nothing;

  perform authz.write_audit('fulfilment.task_reassigned', v_task.legal_entity_id, v_task.branch_id,
    -- B1R1 (20261227000100): the reason and the status the task has.
    'fulfilment_task', v_task.id, v_reason,
    jsonb_build_object('dealId', v_task.deal_id, 'fromUserId', v_from, 'toUserId', p_to_user_id, 'status', v_task.status));
  return jsonb_build_object('taskId', v_task.id, 'outcome', 'created');
end;
$$;

-- From 20261227000100_b1r1_task_move.sql:205-316.
create or replace function public.flight_group_reassign(
  p_deal_id uuid, p_expected_assignee uuid, p_to_user_id uuid, p_reason text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_uid uuid := (select auth.uid());
  v_reason text := authz.flight_norm_text(p_reason);
  v_task public.fulfilment_tasks%rowtype;
  v_moved uuid[] := '{}'::uuid[];
  v_from uuid[] := '{}'::uuid[];
  v_payload jsonb;
  v_replay jsonb;
  v_result jsonb;
  v_first uuid;
  v_mode text;  -- B1R1 (20261227000100)
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or not authz.is_branch_sales_manager(p_deal_id) or authz.holds_role('flight', v_deal.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.flight_refuse_gate(p_deal_id);
  if p_expected_assignee is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'expectedAssignee';
  end if;
  if p_to_user_id is null or not authz.is_active_department_person(p_to_user_id, v_deal.legal_entity_id, 'flight') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'toUserId';
  end if;
  if v_reason is null or length(v_reason) not between 10 and 300 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;
  v_payload := jsonb_build_object('dealId', p_deal_id, 'expectedAssignee', p_expected_assignee, 'toUserId', p_to_user_id,
    'reason', v_reason);
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'flight_group_reassign', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  perform authz.flight_lock_group(p_deal_id);
  -- 20261201000160: a duplicate that raced the first call returns its stored result.
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'flight_group_reassign', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  -- B1R1 (20261227000100): a group in progress moves as before; a group with no flight
  -- in progress whose open flights are completed moves those.
  v_mode := case
    when exists (select 1 from public.fulfilment_tasks t
                 where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress') then 'in_progress'
    when exists (select 1 from public.fulfilment_tasks t
                 where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'completed'
                   and t.closed_state is null) then 'completed'
    end;
  if v_mode is null then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  -- Every in-progress task is held by the expected person (or already by the
  -- new one: a group split by the old per-task claims is joined this way).
  if exists (select 1 from public.fulfilment_tasks t
             where t.deal_id = p_deal_id and t.department = 'flight'
               and t.status = v_mode and (v_mode = 'in_progress' or t.closed_state is null)  -- B1R1 (20261227000100)
               and t.assignee_user_id not in (p_expected_assignee, p_to_user_id)) then
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  select t.id into v_first from public.fulfilment_tasks t join public.service_items i on i.id = t.service_item_id
  where t.deal_id = p_deal_id and t.department = 'flight' order by i.item_no, t.id limit 1;

  perform set_config('authz.task_transition', 'reassign', true);
  for v_task in
    select t.* from public.fulfilment_tasks t join public.service_items i on i.id = t.service_item_id
    where t.deal_id = p_deal_id and t.department = 'flight'
      and (t.status = v_mode and (v_mode = 'in_progress' or t.closed_state is null)
           -- B1R1 (20261227000100): open finished flights of the expected person move with the group.
           or (v_mode = 'in_progress' and t.status = 'completed' and t.closed_state is null
               and t.assignee_user_id = p_expected_assignee))
      and t.assignee_user_id is distinct from p_to_user_id
    order by i.item_no, t.id
  loop
    update public.fulfilment_tasks t set assignee_user_id = p_to_user_id, updated_at = now() where t.id = v_task.id;
    v_moved := v_moved || v_task.id;
    if not (v_task.assignee_user_id = any (v_from)) then
      v_from := v_from || v_task.assignee_user_id;
    end if;
    perform authz.write_audit('fulfilment.task_reassigned', v_task.legal_entity_id, v_task.branch_id,
      'fulfilment_task', v_task.id, v_reason,
      jsonb_build_object('dealId', p_deal_id, 'fromUserId', v_task.assignee_user_id, 'toUserId', p_to_user_id,
        'group', true, 'status', v_task.status));  -- B1R1 (20261227000100)
  end loop;
  perform set_config('authz.task_transition', '', true);

  if cardinality(v_moved) > 0 then
    update public.deal_assignments a set ended_at = now()
    where a.deal_id = p_deal_id and a.assignment_kind = 'flight' and a.user_id = any (v_from) and a.ended_at is null
      and not exists (select 1 from public.fulfilment_tasks t
                      where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress'
                        and t.assignee_user_id = a.user_id);
    insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
    values (p_deal_id, v_deal.legal_entity_id, p_to_user_id, 'flight', v_uid)
    on conflict (deal_id, user_id, assignment_kind) where ended_at is null do nothing;
    perform authz.write_audit('flight.group_reassigned', v_deal.legal_entity_id, v_deal.branch_id,
      'fulfilment_task', v_first, v_reason,
      jsonb_build_object('dealId', p_deal_id, 'taskIds', to_jsonb(v_moved), 'fromUserIds', to_jsonb(v_from),
        'toUserId', p_to_user_id, 'status', v_mode));  -- B1R1 (20261227000100)
  end if;

  v_result := jsonb_build_object('dealId', p_deal_id, 'taskIds', to_jsonb(v_moved), 'toUserId', p_to_user_id,
    'outcome', case when cardinality(v_moved) = 0 then 'existing' else 'updated' end);
  return authz.flight_remember(v_deal.legal_entity_id, p_request_id, 'flight_group_reassign', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 6. Passenger save: the functions of 20261228000700
-- ===========================================================================

-- From 20261227000300_b1r1_passenger_stop.sql:33-194.
create or replace function public.deal_travellers_save(p_deal_id uuid, p_expected_row_version integer, p_travellers jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_draft uuid;
  v_row jsonb;
  v_seq integer;
  v_seqs integer[] := '{}'::integer[];
  v_count integer := 0;
  v_removed integer := 0;
  v_over text[];  -- VN
  v_high integer;  -- Visa build (20261202000200)
  v_reused integer;  -- Visa build (20261202000200)
begin
  perform authz.refuse_removed_deal(p_deal_id);
  if p_deal_id is null or not authz.can_edit_booking_draft(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.service_items_enabled() then
    raise exception 'service_items_disabled' using errcode = '55000';
  end if;
  if authz.deal_not_active(p_deal_id) then
    raise exception 'deal_not_active' using errcode = '55000';
  end if;
  select v.id into v_draft from public.booking_versions v
  where v.deal_id = p_deal_id and v.status = 'draft' and v.service_type = 'package';
  if v_draft is null then
    if exists (select 1 from public.booking_versions v where v.deal_id = p_deal_id and v.status = 'draft') then
      raise exception 'invalid_input' using errcode = '22023', hint = 'version';
    end if;
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_ver := authz.lock_package_draft(v_draft);
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);
  if p_travellers is null or jsonb_typeof(p_travellers) <> 'array' or jsonb_array_length(p_travellers) > 100 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'travellers';
  end if;

  -- Validate every row before writing anything.
  for v_row in select e from jsonb_array_elements(p_travellers) e loop
    v_count := v_count + 1;
    if jsonb_typeof(v_row) <> 'object'
       -- B1.1: ageYears, specialNeeds
       or exists (select 1 from jsonb_object_keys(v_row) k where k not in ('fullName', 'type', 'seq', 'ageYears', 'specialNeeds',
                                                                          'specialRequests'))  -- VN
       or not authz.sf_text_ok(v_row -> 'fullName', 120, true)
       or not authz.sf_int_ok(v_row -> 'seq', 1, 100, true)
       or jsonb_typeof(v_row -> 'type') <> 'string' or (v_row #>> '{type}') not in ('adult', 'child', 'infant')
       or not authz.sf_int_ok(v_row -> 'ageYears', 0, 17, false)
       or not authz.sf_text_ok(v_row -> 'specialNeeds', 500, false)
       -- VN: special request codes (absent = unchanged; null or [] = none).
       or (v_row ? 'specialRequests' and jsonb_typeof(v_row -> 'specialRequests') not in ('array', 'null'))
       or (jsonb_typeof(v_row -> 'specialRequests') = 'array' and (
             exists (select 1 from jsonb_array_elements(v_row -> 'specialRequests') c where jsonb_typeof(c) <> 'string')
             or not authz.vn_codes_ok(array(select jsonb_array_elements_text(v_row -> 'specialRequests'))))) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'travellers[' || v_count::text || ']';
    end if;
    v_seq := (v_row #>> '{seq}')::integer;
    if v_seq = any (v_seqs) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'travellers[' || v_count::text || '].seq';
    end if;
    v_seqs := v_seqs || v_seq;
  end loop;

  -- Visa build (20261202000200) (QB1): a traveller number is never reused on a Deal. A
  -- posted seq that is not a current traveller must be above every seq the
  -- Deal has ever used (computed before this save writes anything).
  v_high := authz.deal_traveller_seq_high(p_deal_id);
  select e.n into v_reused
  from jsonb_array_elements(p_travellers) with ordinality as e(v, n)
  where (e.v #>> '{seq}')::integer <= v_high
    and not exists (select 1 from public.deal_travellers t
                    where t.deal_id = p_deal_id and t.seq = (e.v #>> '{seq}')::integer)
  order by e.n limit 1;
  if found then
    raise exception 'traveller_seq_reused' using errcode = '22023', hint = 'travellers[' || v_reused::text || '].seq';
  end if;

  -- VN: on a draft with recorded adults, rows of a type never exceed the declared count.
  if v_ver.adults_count is not null then
    select array_remove(array[
      case when count(*) filter (where e #>> '{type}' = 'adult') > v_ver.adults_count then 'adult' end,
      case when count(*) filter (where e #>> '{type}' = 'child') > coalesce(v_ver.children_count, 0) then 'child' end,
      case when count(*) filter (where e #>> '{type}' = 'infant') > coalesce(v_ver.infants_count, 0) then 'infant' end], null)
    into v_over
    from jsonb_array_elements(p_travellers) e;
    if cardinality(v_over) > 0 then
      raise exception 'traveller_count_exceeded' using errcode = '22023', hint = array_to_string(v_over, ',');
    end if;
  end if;

  -- Names frozen in a confirmed version cannot change through this command
  -- (B1.1 revision: a revision draft may change them; customer_material).
  if v_ver.revises_version_id is null and exists (
    select 1 from public.booking_versions v
    join public.booking_version_travellers s on s.booking_version_id = v.id
    where v.deal_id = p_deal_id and v.status = 'confirmed'
      and not exists (
        select 1 from jsonb_array_elements(p_travellers) e
        where (e #>> '{seq}')::integer = s.seq and btrim(e #>> '{fullName}', E' \t\r\n') = s.full_name)
  ) then
    raise exception 'traveller_identity_locked' using errcode = '55000';
  end if;
  -- B1R1 (20261227000300): in a change after confirmation an accepted passenger keeps
  -- their place and name (capital letters and spacing may be corrected).
  if v_ver.change_request_id is not null and exists (
    select 1 from public.booking_version_travellers s
    where s.booking_version_id = v_ver.revises_version_id
      and not exists (
        select 1 from jsonb_array_elements(p_travellers) e
        where (e #>> '{seq}')::integer = s.seq
          and authz.traveller_name_key(e #>> '{fullName}') = authz.traveller_name_key(s.full_name))
  ) then
    raise exception 'traveller_identity_locked' using errcode = '55000', hint = 'change_draft';
  end if;
  -- B1R1 (20261227000300): in a fix of a returned booking an accepted passenger keeps their place.
  if v_ver.revises_version_id is not null and v_ver.change_request_id is null and exists (
    select 1 from public.booking_version_travellers s
    where s.booking_version_id = v_ver.revises_version_id
      and not exists (
        select 1 from jsonb_array_elements(p_travellers) e
        where (e #>> '{seq}')::integer = s.seq)
  ) then
    raise exception 'traveller_identity_locked' using errcode = '55000', hint = 'fix_draft';
  end if;

  -- B1.1: upsert by seq.
  delete from public.service_item_travellers p
  where p.booking_version_id = v_ver.id and p.traveller_seq <> all (v_seqs);
  delete from public.deal_travellers t where t.deal_id = p_deal_id and t.seq <> all (v_seqs);
  get diagnostics v_removed = row_count;
  insert into public.deal_travellers as t (deal_id, legal_entity_id, seq, full_name, traveller_type, age_years, special_needs,
    special_requests)  -- VN
  select p_deal_id, v_ver.legal_entity_id, (e #>> '{seq}')::integer, btrim(e #>> '{fullName}', E' \t\r\n'), e #>> '{type}',
    authz.sf_int_value(e -> 'ageYears'), authz.b11_text(e -> 'specialNeeds'),
    -- VN: absent = the stored codes of that seq (none for a new row).
    case when e ? 'specialRequests'
         then case when jsonb_typeof(e -> 'specialRequests') = 'array'
                   then array(select c from jsonb_array_elements_text(e -> 'specialRequests') c order by c)
                   else '{}'::text[] end
         else coalesce((select o.special_requests from public.deal_travellers o
                        where o.deal_id = p_deal_id and o.seq = (e #>> '{seq}')::integer), '{}'::text[]) end
  from jsonb_array_elements(p_travellers) e
  on conflict (deal_id, seq) do update
    set full_name = excluded.full_name, traveller_type = excluded.traveller_type, age_years = excluded.age_years,
        special_needs = excluded.special_needs, special_requests = excluded.special_requests
    where (t.full_name, t.traveller_type, t.age_years, t.special_needs, t.special_requests)
          is distinct from (excluded.full_name, excluded.traveller_type, excluded.age_years, excluded.special_needs,
                            excluded.special_requests);
  -- VN (lead ruling Q5): hotels following the booking adults (adult travellers count when no party is recorded).
  perform authz.vn_refresh_hotel_adults(v_ver.id);
  v_ver := authz.bump_package_version(v_ver.id);

  -- Count only; no names.
  perform authz.write_audit('booking.travellers_saved', v_ver.legal_entity_id, v_ver.branch_id,
    'booking_version', v_ver.id, null,
    jsonb_build_object('dealId', p_deal_id, 'versionNo', v_ver.version_no, 'travellerCount', v_count,
      'removedCount', v_removed, 'rowVersion', v_ver.row_version));
  return jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash);
end;
$$;

-- From 20261206000200_conflict_code_all.sql:3215-3353.
create or replace function public.deal_traveller_name_fill(
  p_deal_id uuid, p_version_id uuid, p_seq integer, p_full_name text, p_traveller_type text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_ver public.booking_versions%rowtype;
  v_uid uuid := (select auth.uid());
  v_name text := btrim(coalesce(p_full_name, ''), E' \t\r\n');
  v_payload jsonb;
  v_replay jsonb;
  v_result jsonb;
  v_slots jsonb;
  v_flight_items uuid[];
  v_item record;
  v_task record;
  v_sectors integer := 0;
  v_n integer;
  v_cap integer;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or not authz.flight_can_fill_names(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.flight_refuse_gate(p_deal_id);
  -- Book now's traveller name rule (authz.sf_text_ok, 120 characters, trimmed).
  if p_full_name is null or not authz.sf_text_ok(to_jsonb(p_full_name), 120, true) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fullName';
  end if;
  if p_traveller_type is null or p_traveller_type not in ('adult', 'child', 'infant') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'type';
  end if;
  if p_seq is null or p_seq not between 1 and 100 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'seq';
  end if;
  if p_version_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'versionId';
  end if;
  v_payload := jsonb_build_object('dealId', p_deal_id, 'versionId', p_version_id, 'seq', p_seq, 'fullName', v_name,
    'type', p_traveller_type);
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'deal_traveller_name_fill', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  perform authz.flight_lock_group(p_deal_id);
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'deal_traveller_name_fill', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_ver from public.booking_versions v where v.deal_id = p_deal_id and v.status = 'confirmed' for update;
  if v_ver.id is distinct from p_version_id then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  -- Only a blank: the seq is free and a name is still missing.
  if exists (select 1 from public.booking_version_travellers s where s.booking_version_id = v_ver.id and s.seq = p_seq)
     or exists (select 1 from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq) then
    raise exception 'name_already_set' using errcode = '55000';
  end if;
  v_slots := authz.flight_name_slots(p_deal_id);
  if jsonb_array_length(v_slots) = 0 then
    raise exception 'name_already_set' using errcode = '55000';
  end if;
  if not exists (select 1 from jsonb_array_elements(v_slots) e where (e ->> 'seq')::integer = p_seq) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'seq';
  end if;
  -- The type must still be missing when the party counts are recorded.
  if coalesce(v_ver.adults_count, v_ver.pax_total) is not null then
    select count(*) into v_n from public.booking_version_travellers s
    where s.booking_version_id = v_ver.id and s.traveller_type = p_traveller_type;
    v_cap := case p_traveller_type
                  when 'adult' then coalesce(v_ver.adults_count,
                                             v_ver.pax_total - coalesce(v_ver.children_count, 0) - coalesce(v_ver.infants_count, 0))
                  when 'child' then coalesce(v_ver.children_count, 0)
                  else coalesce(v_ver.infants_count, 0) end;
    if v_n >= v_cap then
      raise exception 'invalid_input' using errcode = '22023', hint = 'type';
    end if;
  end if;

  -- Flight items that miss a name get the traveller.
  select coalesce(array_agg(t.service_item_id), '{}'::uuid[]) into v_flight_items
  from public.fulfilment_tasks t
  where t.deal_id = p_deal_id and t.department = 'flight' and t.status <> 'completed'
    and authz.task_current_version(t.id) = v_ver.id and authz.flight_unnamed_count(t.id) > 0;

  perform set_config('authz.traveller_fill', 'fill:' || txid_current()::text, true);
  -- Every other item that follows "every traveller" keeps exactly its current participants.
  for v_item in
    select f.service_item_id, f.legal_entity_id from public.service_item_facts f
    where f.booking_version_id = v_ver.id and not (f.service_item_id = any (v_flight_items))
      and not exists (select 1 from public.service_item_travellers p
                      where p.booking_version_id = v_ver.id and p.service_item_id = f.service_item_id)
  loop
    insert into public.service_item_travellers (booking_version_id, service_item_id, legal_entity_id, traveller_seq)
    select v_ver.id, v_item.service_item_id, v_item.legal_entity_id, s.seq
    from public.booking_version_travellers s where s.booking_version_id = v_ver.id;
  end loop;
  insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
  values (p_deal_id, v_deal.legal_entity_id, p_seq, v_name, p_traveller_type);
  insert into public.booking_version_travellers (booking_version_id, legal_entity_id, seq, full_name, traveller_type)
  values (v_ver.id, v_ver.legal_entity_id, p_seq, v_name, p_traveller_type);
  insert into public.service_item_travellers (booking_version_id, service_item_id, legal_entity_id, traveller_seq)
  select v_ver.id, p.service_item_id, p.legal_entity_id, p_seq
  from (select distinct pp.service_item_id, pp.legal_entity_id from public.service_item_travellers pp
        where pp.booking_version_id = v_ver.id and pp.service_item_id = any (v_flight_items)) p;
  perform set_config('authz.traveller_fill', '', true);

  -- Taken flights whose itinerary reflects this version: on every active booking / screenshot sector.
  for v_task in
    select t.id, t.legal_entity_id, t.deal_id, t.service_item_id from public.fulfilment_tasks t
    join public.flight_task_state s on s.task_id = t.id and s.basis_version_id = v_ver.id
    where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress'
      and p_seq = any (authz.item_participant_seqs(t.service_item_id, v_ver.id))
  loop
    insert into public.flight_sector_passengers (legal_entity_id, deal_id, task_id, sector_id, traveller_seq, created_by)
    select v_task.legal_entity_id, v_task.deal_id, v_task.id, x.id, p_seq, v_uid
    from public.flight_sectors x
    where x.task_id = v_task.id and x.status = 'active' and x.origin in ('booking', 'screenshot')
      and not exists (select 1 from public.flight_sector_passengers p
                      where p.sector_id = x.id and p.traveller_seq = p_seq and p.ended_at is null);
    get diagnostics v_n = row_count;
    v_sectors := v_sectors + v_n;
  end loop;

  insert into public.deal_traveller_fills (legal_entity_id, deal_id, booking_version_id, traveller_seq, traveller_type, filled_by,
    request_id)
  values (v_deal.legal_entity_id, p_deal_id, v_ver.id, p_seq, p_traveller_type, v_uid, p_request_id);
  perform authz.write_audit('booking.traveller_name_filled', v_deal.legal_entity_id, v_deal.branch_id,
    'booking_version', v_ver.id, null,
    jsonb_build_object('dealId', p_deal_id, 'versionId', v_ver.id, 'versionNo', v_ver.version_no, 'seq', p_seq,
      'type', p_traveller_type, 'flightItemCount', cardinality(v_flight_items), 'sectorCount', v_sectors));
  v_result := jsonb_build_object('dealId', p_deal_id, 'versionId', v_ver.id, 'seq', p_seq, 'type', p_traveller_type,
    'flightItemCount', cardinality(v_flight_items), 'outcome', 'created');
  return authz.flight_remember(v_deal.legal_entity_id, p_request_id, 'deal_traveller_name_fill', v_payload, v_result);
end;
$$;

commit;
