-- TripNavigate CRM - Batch 1 release 2 (B1R2), file 4 of 6: passenger ID files
-- while a draft that follows a confirmed booking version is open.
--
-- Contract: Tripnavigate-docs implementation/batch1-workflow-repair-2026-12-27/contract-release2.md
-- sections 1.5, 2.5 to 2.7, 2.9 and 2.10 (corrections: contract-release2-corrections.md).
-- Needs 20261228000100 (authz.booking_draft_passenger_images and
-- public.traveller_id_proofs.draft_version_id).
--
-- Rule: an ID file attached while such a draft is open belongs to the draft
-- (draft_version_id) until the draft is submitted or applied. The booking
-- form's own readers see it; desks and Accounts see the accepted passengers
-- and files, and it is not copied to Bitrix. A first draft follows neither
-- rule and answers as before.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R2 (20261228000500)"):
--   public.traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text):
--     20261206000200_conflict_code_all.sql:7517-7603
--   public.traveller_id_proof_remove(uuid, integer): 20261120000100_b12_traveller_id_proof.sql:490-523
--   authz.traveller_id_proofs_json(uuid): 20261120000100_b12_traveller_id_proof.sql:297-309
--   authz.booking_issues(uuid): 20261214000200_dc_contact_tick_readiness.sql:52-163
--   public.intake_checklist(uuid): 20261214000200_dc_contact_tick_readiness.sql:169-434
--   public.traveller_id_proofs_for_task(uuid): 20261203000100_phase0_flight_id_rule.sql:602-636
--   public.traveller_id_proofs_for_deal(uuid): 20261120000100_b12_traveller_id_proof.sql:593-615
--   public.deal_documents_list(uuid): 20261121000110_deal_documents_read.sql:95-186
--   public.traveller_id_proof_authorize_download(uuid): 20261120000100_b12_traveller_id_proof.sql:528-550
--   public.bitrix_id_proof_copy_claim(integer, integer): 20261120000700_b12_id_proof_bitrix_copy.sql:252-316
--
-- New: authz.draft_view_allowed(uuid),
--   authz.id_proof_counts_in_draft(public.traveller_id_proofs),
--   authz.accepted_passengers(uuid). No grant to any API role.
--   public.traveller_id_proof_begin with a ninth argument, the passenger's name as the form
--   showed it (authenticated only, as the eight-argument one, which calls it without a name).
--   Another name than the stored one answers not_found and nothing is written.
--
-- No new token. New hint of traveller_identity_locked (55000): 'accepted_file'
-- (public.traveller_id_proof_remove). Its check is the one block between the
-- two ACCEPTED-FILE-REFUSAL markers.
--
-- Lock order: Deal, draft (for share, only when it follows a version),
-- passenger row, file.
--
-- Rollback (forward-only): a NEW migration restoring the bodies from the lines
-- named above.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

-- The booking form's own readers (the gate of public.booking_form_get).
create function authz.draft_view_allowed(p_deal uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.can_edit_booking_draft(p_deal) or authz.can_confirm_booking(p_deal), false)
$$;

-- Whether a file counts for the draft: for a passenger whose name the open draft changed, only that draft's files.
create function authz.id_proof_counts_in_draft(p_file public.traveller_id_proofs) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_file.draft_version_id is not null
      or not exists (select 1 from authz.booking_draft_passenger_images m
                     where m.traveller_id = p_file.traveller_id and m.kind = 'touched' and m.name_changed)
$$;

-- The passengers a viewer outside the draft is shown: untouched live rows and the images of touched ones.
create function authz.accepted_passengers(p_deal uuid)
returns table (traveller_id uuid, seq integer, full_name text, traveller_type text)
language sql stable security definer set search_path = '' as $$
  select t.id, t.seq, t.full_name, t.traveller_type
  from public.deal_travellers t
  where t.deal_id = p_deal
    and not exists (select 1 from authz.booking_draft_passenger_images m where m.deal_id = p_deal and m.seq = t.seq)
  union all
  select m.traveller_id, m.seq, m.passenger ->> 'full_name', m.passenger ->> 'traveller_type'
  from authz.booking_draft_passenger_images m
  where m.deal_id = p_deal and m.kind = 'touched'
$$;

revoke all on function authz.draft_view_allowed(uuid) from public, anon, authenticated, service_role;
revoke all on function authz.id_proof_counts_in_draft(public.traveller_id_proofs) from public, anon, authenticated, service_role;
revoke all on function authz.accepted_passengers(uuid) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Commands
-- ===========================================================================

-- public.traveller_id_proof_begin with the name the form showed (new signature): body from
-- 20261206000200_conflict_code_all.sql:7517-7603. No argument has a default, so a call by name with the
-- eight older arguments reaches the function below and never this one.
create function public.traveller_id_proof_begin(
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
  v_draft public.booking_versions%rowtype;  -- B1R2 (20261228000500)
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
  -- B1R2 (20261228000500): a draft that revises a version is held, so a submit or an apply
  -- either sees this file or finishes first. Order: Deal, draft, passenger row.
  select * into v_draft from public.booking_versions v
  where v.deal_id = p_deal_id and v.status = 'draft' and v.service_type = 'package';
  if v_draft.revises_version_id is not null then
    select * into v_draft from public.booking_versions v
    where v.deal_id = p_deal_id and v.status = 'draft' and v.service_type = 'package' for share;
  end if;
  -- Review D3-1: FOR SHARE conflicts with the row lock of a rename or delete
  -- (deal_travellers_save): a save waits for this upload's commit, so its
  -- detach sees the new proof; a begin that waited for a save reads the row
  -- as saved (a deleted row is not_found).
  select * into v_traveller from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq for share;
  if v_traveller.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  -- B1R2 (20261228000500): the form names the passenger it showed. Read after the Deal, the draft
  -- and the passenger row are held, so a discard or withdraw that ran first is seen.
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
      where f.traveller_id = v_traveller.id and f.status in ('pending_upload', 'stored')
        and authz.id_proof_counts_in_draft(f)) >= 4 then  -- B1R2 (20261228000500)
    raise exception 'id_proof_limit' using errcode = '55000';
  end if;

  v_path := v_deal.legal_entity_id::text || '/' || v_deal.id::text || '/' || v_traveller.id::text || '/' || v_id::text;
  insert into public.traveller_id_proofs
    (id, deal_id, legal_entity_id, traveller_id, traveller_seq, booking_version_id, request_id, consent_by, consent_at,
     object_path, file_name, mime, size_bytes, sha256, uploaded_by,
     draft_version_id)  -- B1R2 (20261228000500)
  values (v_id, v_deal.id, v_deal.legal_entity_id, v_traveller.id, v_traveller.seq,
    (authz.deal_current_version(p_deal_id)).id, p_request_id, (select auth.uid()), now(), v_path, v_name, p_mime,
    p_size_bytes, v_sha, (select auth.uid()),
    case when v_draft.revises_version_id is not null then v_draft.id end);  -- B1R2 (20261228000500)

  -- No file name in the audit record (it may carry a person's name).
  perform authz.write_audit('booking.id_proof_started', v_deal.legal_entity_id, v_deal.branch_id,
    'traveller_id_proof', v_id, null,
    jsonb_build_object('dealId', v_deal.id, 'fileId', v_id, 'travellerSeq', v_traveller.seq,
      'mime', p_mime, 'sizeBytes', p_size_bytes));
  return jsonb_build_object('fileId', v_id, 'outcome', 'created', 'status', 'pending_upload', 'rowVersion', 1,
    'objectPath', v_path);
end;
$$;
revoke all on function public.traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text, text)
  to authenticated;

-- public.traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text): replaces
-- 20261206000200_conflict_code_all.sql:7517-7603
create or replace function public.traveller_id_proof_begin(
  p_deal_id uuid, p_seq integer, p_request_id uuid, p_consent boolean, p_file_name text, p_mime text,
  p_size_bytes integer, p_sha256 text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  -- B1R2 (20261228000500): one body; a caller that does not name the passenger gets no name test.
  return public.traveller_id_proof_begin(p_deal_id, p_seq, p_request_id, p_consent, p_file_name, p_mime,
    p_size_bytes, p_sha256, null);
end;
$$;

-- public.traveller_id_proof_remove(uuid, integer): from 20261120000100_b12_traveller_id_proof.sql:490-523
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
  -- B1R2 (20261228000500) ACCEPTED-FILE-REFUSAL start: a stored file of the accepted booking
  -- stays while a draft that revises it is open.
  if v_file.status = 'stored' and v_file.draft_version_id is null and exists (
       select 1 from public.booking_versions v
       where v.deal_id = v_file.deal_id and v.status = 'draft' and v.revises_version_id is not null) then
    raise exception 'traveller_identity_locked' using errcode = '55000', hint = 'accepted_file';
  end if;
  -- B1R2 (20261228000500) ACCEPTED-FILE-REFUSAL end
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

-- ===========================================================================
-- 3. Draft readiness and the editor's file list
-- ===========================================================================

-- authz.traveller_id_proofs_json(uuid): from 20261120000100_b12_traveller_id_proof.sql:297-309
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
    and authz.id_proof_counts_in_draft(f)  -- B1R2 (20261228000500)
$$;

-- authz.booking_issues(uuid): from 20261214000200_dc_contact_tick_readiness.sql:52-163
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
             and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored'
               and authz.id_proof_counts_in_draft(f)))  -- B1R2 (20261228000500)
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

-- public.intake_checklist(uuid): from 20261214000200_dc_contact_tick_readiness.sql:169-434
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
    and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored'
      and authz.id_proof_counts_in_draft(f));  -- B1R2 (20261228000500)
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'id_proof_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  select coalesce(array_agg(t.seq order by t.seq), '{}'::integer[]) into v_seqs
  from public.deal_travellers t
  where t.deal_id = p_deal_id and t.traveller_type in ('child', 'infant')
    and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored'
      and authz.id_proof_counts_in_draft(f));  -- B1R2 (20261228000500)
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

-- ===========================================================================
-- 4. File readers
-- ===========================================================================

-- public.traveller_id_proofs_for_task(uuid): from 20261203000100_phase0_flight_id_rule.sql:602-636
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
  -- B1R2 (20261228000500): always the accepted passengers and files, whoever reads.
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
            where f.traveller_id = t.traveller_id and f.status = 'stored'  -- B1R2 (20261228000500)
              and f.draft_version_id is null), '[]'::jsonb)) order by t.seq)  -- B1R2 (20261228000500)
      from authz.accepted_passengers(v_task.deal_id) t  -- B1R2 (20261228000500)
      where t.seq = any (authz.item_participant_seqs(v_task.service_item_id, authz.task_current_version(v_task.id)))),
      '[]'::jsonb));
end;
$$;

-- public.traveller_id_proofs_for_deal(uuid): from 20261120000100_b12_traveller_id_proof.sql:593-615
create or replace function public.traveller_id_proofs_for_deal(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_draft_view boolean := authz.draft_view_allowed(p_deal_id);  -- B1R2 (20261228000500)
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_deal_id is null or authz.id_proof_viewer_role(p_deal_id) is null
     or exists (select 1 from public.deals d where d.id = p_deal_id and d.removed_at is not null) then
    return null;
  end if;
  -- B1R2 (20261228000500): readers outside the draft get the accepted passengers and files.
  if not v_draft_view then
    return jsonb_build_object(
      'dealId', p_deal_id,
      'travellers', coalesce((
        select jsonb_agg(jsonb_build_object(
            'seq', t.seq, 'fullName', t.full_name, 'type', t.traveller_type,
            'idProofs', coalesce((
              select jsonb_agg(jsonb_build_object('fileId', f.id, 'fileName', f.file_name, 'mime', f.mime,
                  'sizeBytes', f.size_bytes, 'storedAt', f.stored_at) order by f.created_at, f.id)
              from public.traveller_id_proofs f
              where f.traveller_id = t.traveller_id and f.status = 'stored'
                and f.draft_version_id is null), '[]'::jsonb)) order by t.seq)
        from authz.accepted_passengers(p_deal_id) t), '[]'::jsonb));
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
            where f.traveller_id = t.id and f.status = 'stored'
              and authz.id_proof_counts_in_draft(f)), '[]'::jsonb)) order by t.seq)  -- B1R2 (20261228000500)
      from public.deal_travellers t where t.deal_id = p_deal_id), '[]'::jsonb));
end;
$$;

-- public.deal_documents_list(uuid): from 20261121000110_deal_documents_read.sql:95-186
create or replace function public.deal_documents_list(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_id_proofs boolean;
  v_draft_view boolean;  -- B1R2 (20261228000500)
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
  v_draft_view := authz.draft_view_allowed(v_deal.id);  -- B1R2 (20261228000500)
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
      and (f.draft_version_id is null or v_draft_view)  -- B1R2 (20261228000500)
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

-- public.traveller_id_proof_authorize_download(uuid): from 20261120000100_b12_traveller_id_proof.sql:528-550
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
  -- B1R2 (20261228000500): a draft file is not found for a reader outside the draft.
  if v_file.status <> 'stored'
     or (v_file.draft_version_id is not null and not authz.draft_view_allowed(v_file.deal_id)) then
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

-- ===========================================================================
-- 5. Copy jobs
-- ===========================================================================

-- public.bitrix_id_proof_copy_claim(integer, integer): from 20261120000700_b12_id_proof_bitrix_copy.sql:252-316
create or replace function public.bitrix_id_proof_copy_claim(p_limit integer, p_lease_seconds integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_out jsonb := '[]'::jsonb;
  v_token uuid;
  v_deals uuid[] := '{}';
  v_other uuid;  -- B1R2 (20261228000500)
  r record;
begin
  if p_limit is null or p_limit not between 1 and 20 or p_lease_seconds is null or p_lease_seconds not between 30 and 900 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'limit';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bitrix_id_proof_copy_claim', 0));
  for r in
    select j.id, j.deal_id, j.status, p.status as proof_status, d.removed_at, c.id as cfg_id,
      j.traveller_id, j.file_sha256  -- B1R2 (20261228000500)
    from public.bitrix_id_proof_copy_jobs j
    join public.traveller_id_proofs p on p.id = j.id_proof_id
    join public.deals d on d.id = j.deal_id
    left join public.integration_intake_config c
      on c.portal_member_id = j.source_portal and c.enabled and c.bitrix_id_proof_copy
    where j.status in ('pending', 'unknown') and j.next_attempt_at <= now()
      and (j.locked_until is null or j.locked_until < now())
      -- B1R2 (20261228000500): a file of an open draft waits; it is copied after the draft is
      -- submitted or applied. Once the file is removed, its job is settled below.
      and (p.draft_version_id is null or p.status <> 'stored')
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
        -- B1R2 (20261228000500): the same scan attached again for the same passenger takes the job
        -- over (a job is unique per Deal, passenger and content). A file outside a draft first.
        v_other := null;
        if r.removed_at is null then
          select p2.id into v_other
          from public.traveller_id_proofs p2
          where p2.deal_id = r.deal_id and p2.traveller_id = r.traveller_id and p2.sha256 = r.file_sha256
            and p2.status = 'stored'
          order by (p2.draft_version_id is not null), p2.stored_at, p2.id
          limit 1;
        end if;
        if v_other is not null then
          update public.bitrix_id_proof_copy_jobs j
          set id_proof_id = v_other, updated_at = now()
          where j.id = r.id;
        else
          update public.bitrix_id_proof_copy_jobs j
          set status = 'cancelled', last_error_code = case when r.removed_at is not null then 'deal_removed' else 'proof_removed' end,
              updated_at = now()
          where j.id = r.id;
        end if;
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

commit;
