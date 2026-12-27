-- TripNavigate CRM - Batch 1 release 2 (B1R2), file 3 of 6: passport details while a draft that
-- follows a confirmed booking version is open.
--
-- Contract: Tripnavigate-docs implementation/batch1-workflow-repair-2026-12-27/contract-release2.md
-- (version 2) sections 1.4, 2.8 and 3 (corrections: contract-release2-corrections.md).
--
-- The rule: what the draft's editor types follows the draft; what a desk types goes to the
-- accepted record and to the same person's live row; while the draft renames or removes a
-- passenger, the desk waits until the draft is settled. Desks read the accepted passport details.
--
-- New (authz, no grant to any API role):
--   authz.traveller_identity_current(uuid, integer): the accepted passport row of a passenger.
--   authz.traveller_identity_write(uuid, integer, integer, jsonb, text, text): the one writer of passport
--     details; body copied from public.traveller_identity_save, 20261210000100:190-352, with the
--     routing by p_route ('editor' or 'desk') and the test of the name the form showed.
-- New (authenticated only, as the four-argument one):
--   public.traveller_identity_save(uuid, integer, integer, jsonb, text): the passenger drawer with the
--     passenger's name as the form showed it. Another name than the stored one answers not_found.
--
-- Replaced (same signature, attributes and grants; changed lines marked "B1R2 (20261228000400)"):
--   public.traveller_identity_save(uuid, integer, integer, jsonb), from 20261210000100:190-352: calls the writer.
--   public.visa_application_set_row(uuid, integer, jsonb, uuid), from 20261202000140:585-780.
--   authz.visa_applicant_json(uuid, boolean, jsonb), from 20261202000120:207-286.
--   authz.visa_applicants_json(uuid, boolean), from 20261119000500:470-496.
--   authz.flight_travellers_json(uuid, uuid, boolean), from 20261201000120:196-213.
--   authz.task_participants_json(uuid, boolean), from 20261119000300:1816-1832.
--
-- Needs 20261228000100 (authz.booking_draft_passenger_images, authz.draft_passenger_image_take).
--
-- No refusal tokens change. New hint of wrong_state (55000): 'passenger_name_change'. It is raised
-- by one block, marked W6-REFUSAL.
--
-- Lock order (section 1.7): Deal, draft, passenger row, passport row, image row.
--
-- Rollback (forward-only): a NEW migration restoring the replaced bodies from the lines named
-- above; the two new functions stay, unused.
--
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. The accepted passport row (new)
-- ===========================================================================

-- At most one row. With an image: the accepted person's passport row, also when the live row is renamed
-- or gone; none for a passenger the draft added. Without an image: the live row.
create function authz.traveller_identity_current(p_deal uuid, p_seq integer) returns setof public.traveller_identities
language sql stable security definer set search_path = '' as $$
  select (jsonb_populate_record(null::public.traveller_identities, m.passport)).*
  from authz.booking_draft_passenger_images m
  where m.deal_id = p_deal and m.seq = p_seq and m.kind = 'touched' and m.passport is not null
  union all
  select x.*
  from public.deal_travellers t join public.traveller_identities x on x.traveller_id = t.id
  where t.deal_id = p_deal and t.seq = p_seq
    and not exists (select 1 from authz.booking_draft_passenger_images m where m.deal_id = p_deal and m.seq = p_seq)
$$;
revoke all on function authz.traveller_identity_current(uuid, integer) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. The one writer of passport details (new)
-- ===========================================================================

-- W1 no draft or a first draft: the live row. W2 editor, no image: the image is taken, then the live row.
-- W3 editor, image: the live row. W4 desk, no image: the live row, no image. W5 desk, touched image with
-- the same name: the image, and on the live row the fields this save changed. W6 desk, renamed or removed
-- in the draft: refused. W7 desk, added in the draft: not found.
create function authz.traveller_identity_write(p_deal_id uuid, p_seq integer, p_expected_row_version integer, p_fields jsonb,
  p_route text, p_shown_name text)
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
  -- B1R2 (20261228000400)
  v_img authz.booking_draft_passenger_images%rowtype;
  v_accepted boolean := false;  -- W5: the save goes to the accepted record (the image)
  v_live public.traveller_identities%rowtype;
  v_new public.traveller_identities%rowtype;
  v_passport jsonb;
  v_passenger jsonb;
  v_accepted_age integer;  -- a child's or infant's age on the trip start of the version the draft follows
begin
  -- B1R2 (20261228000400)
  if p_route is null or p_route not in ('editor', 'desk') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'route';
  end if;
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
  -- B1R2 (20261228000400): the image of this passenger, when the draft follows a confirmed version.
  if v_draft.revises_version_id is not null then
    select * into v_img from authz.booking_draft_passenger_images m
    where m.booking_version_id = v_draft.id and m.seq = p_seq;
    -- B1R2 (20261228000400) W6-REFUSAL (start): the desk waits while the draft renames or removes this passenger.
    if p_route = 'desk' and v_img.kind = 'touched' and v_img.name_changed then
      raise exception 'wrong_state' using errcode = '55000', hint = 'passenger_name_change';
    end if;
    -- B1R2 (20261228000400) W6-REFUSAL (end)
    -- W7: a passenger the draft added is not known to a desk.
    if p_route = 'desk' and v_img.kind = 'added' then
      raise exception 'not_found' using errcode = 'P0002';
    end if;
    v_accepted := p_route = 'desk' and v_img.kind is not distinct from 'touched';
  end if;
  select * into v_trav from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq for update;
  if v_trav.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  -- B1R2 (20261228000400): the form names the passenger it showed. Read after the draft and the
  -- passenger row are held, so a discard or withdraw that ran first is seen.
  if p_shown_name is not null
     and authz.traveller_name_key(p_shown_name) is distinct from authz.traveller_name_key(v_trav.full_name) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_age_before := v_trav.age_years;  -- B2-1
  select * into v_old from public.traveller_identities x where x.traveller_id = v_trav.id for update;
  -- B1R2 (20261228000400) W5: the version check, "absent = unchanged" and the audit follow the accepted passport row.
  if v_accepted then
    v_live := v_old;
    v_old := null;
    if v_img.passport is not null then
      select * into v_old from jsonb_populate_record(null::public.traveller_identities, v_img.passport);
    end if;
  end if;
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

  -- B1R2 (20261228000400): the accepted age for a desk, never the draft's.
  if p_route = 'desk' and v_draft.revises_version_id is not null and v_dob is not null
     and coalesce(v_img.passenger ->> 'traveller_type', v_trav.traveller_type) in ('child', 'infant') then
    select authz.age_on(v_dob, b.trip_start) into v_accepted_age
    from public.booking_versions b where b.id = v_draft.revises_version_id;
    if v_accepted_age not between 0 and 17 then
      v_accepted_age := null;
    end if;
  end if;
  -- B1R2 (20261228000400) W2: the first write of the draft's editor keeps the accepted rows first.
  if v_draft.revises_version_id is not null and p_route = 'editor' and v_img.seq is null then
    perform authz.draft_passenger_image_take(v_draft, p_seq);
  end if;
  -- B1R2 (20261228000400) W5: a desk save on an accepted passenger the draft has touched.
  if v_accepted then
    -- The live row takes only the fields this save changed; every other field stays as the draft has it.
    if (v_old.date_of_birth, v_old.nationality, v_old.passport_number, v_old.passport_expiry, v_old.date_of_marriage,
        v_old.phone, v_old.email, coalesce(v_old.extra_phones, '{}'::text[]))
       is distinct from (v_dob, v_nat, v_pass, v_exp, v_dom, v_phone, v_email, v_extra) then
      v_new := v_live;
      if v_old.date_of_birth is distinct from v_dob then v_new.date_of_birth := v_dob; end if;
      if v_old.nationality is distinct from v_nat then v_new.nationality := v_nat; end if;
      if v_old.passport_number is distinct from v_pass then v_new.passport_number := v_pass; end if;
      if v_old.passport_expiry is distinct from v_exp then v_new.passport_expiry := v_exp; end if;
      if v_old.date_of_marriage is distinct from v_dom then v_new.date_of_marriage := v_dom; end if;
      if v_old.phone is distinct from v_phone then v_new.phone := v_phone; end if;
      if v_old.email is distinct from v_email then v_new.email := v_email; end if;
      if coalesce(v_old.extra_phones, '{}'::text[]) is distinct from v_extra then v_new.extra_phones := v_extra; end if;
      v_new.extra_phones := coalesce(v_new.extra_phones, '{}'::text[]);
      -- B1R2 (20261228000400): the result is checked here, in the function's own words; the table's
      -- check is never reached with a value the caller did not send.
      if v_new.date_of_marriage < v_new.date_of_birth then
        raise exception 'invalid_input' using errcode = '22023', hint = 'dateOfMarriage';
      end if;
      if v_new.date_of_birth is null and v_new.nationality is null and v_new.passport_number is null
         and v_new.passport_expiry is null and v_new.date_of_marriage is null and v_new.phone is null
         and v_new.email is null and cardinality(v_new.extra_phones) = 0 then
        delete from public.traveller_identities x where x.traveller_id = v_trav.id;
      elsif v_live.traveller_id is null then
        insert into public.traveller_identities (traveller_id, deal_id, legal_entity_id, date_of_birth, nationality,
          passport_number, passport_expiry, date_of_marriage, phone, email, updated_by, extra_phones)
        values (v_trav.id, p_deal_id, v_trav.legal_entity_id, v_new.date_of_birth, v_new.nationality,
          v_new.passport_number, v_new.passport_expiry, v_new.date_of_marriage, v_new.phone, v_new.email,
          (select auth.uid()), v_new.extra_phones);
      else
        update public.traveller_identities x
        set date_of_birth = v_new.date_of_birth, nationality = v_new.nationality, passport_number = v_new.passport_number,
            passport_expiry = v_new.passport_expiry, date_of_marriage = v_new.date_of_marriage, phone = v_new.phone,
            email = v_new.email, extra_phones = v_new.extra_phones,
            row_version = x.row_version + 1, updated_by = (select auth.uid())
        where x.traveller_id = v_trav.id;
      end if;
    end if;
    -- The accepted passport row: every value of this save.
    if v_dob is null and v_nat is null and v_pass is null and v_exp is null
       and v_dom is null and v_phone is null and v_email is null and cardinality(v_extra) = 0 then
      v_passport := null;
      v_row := 0;
    else
      v_new := v_old;
      if v_old.traveller_id is null then
        v_new.traveller_id := v_img.traveller_id;
        v_new.deal_id := v_img.deal_id;
        v_new.legal_entity_id := v_img.legal_entity_id;
        v_new.created_at := now();
      end if;
      v_new.date_of_birth := v_dob;
      v_new.nationality := v_nat;
      v_new.passport_number := v_pass;
      v_new.passport_expiry := v_exp;
      v_new.date_of_marriage := v_dom;
      v_new.phone := v_phone;
      v_new.email := v_email;
      v_new.extra_phones := v_extra;
      v_new.row_version := coalesce(v_old.row_version, 0) + 1;
      v_new.updated_by := (select auth.uid());
      v_new.updated_at := now();
      v_passport := to_jsonb(v_new);
      v_row := v_new.row_version;
    end if;
    v_passenger := v_img.passenger;
    if v_accepted_age is not null then
      v_passenger := jsonb_set(v_passenger, '{age_years}', to_jsonb(v_accepted_age));
    end if;
    perform set_config('authz.passenger_draft', 'on:' || txid_current()::text, true);
    update authz.booking_draft_passenger_images m
    set passport = v_passport, passenger = v_passenger, updated_at = now()
    where m.booking_version_id = v_img.booking_version_id and m.seq = v_img.seq;
    perform set_config('authz.passenger_draft', '', true);
  elsif v_dob is null and v_nat is null and v_pass is null and v_exp is null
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
    || case when v_draft_from is not null then jsonb_build_object('ageDerived', true) else '{}'::jsonb end  -- B2-1
    -- B1R2 (20261228000400)
    || jsonb_build_object('route', p_route)
    || case when v_accepted then jsonb_build_object('target', 'both') else '{}'::jsonb end);
  -- B1R2 (20261228000400): a desk's answer holds no value of a draft that follows a confirmed version:
  -- the accepted age when this save changed the date of birth, and no draft row version.
  if p_route = 'desk' and v_draft.revises_version_id is not null then
    return jsonb_build_object('seq', p_seq, 'rowVersion', v_row)
      || case when v_accepted_age is not null and v_old.date_of_birth is distinct from v_dob
              then jsonb_build_object('ageYears', v_accepted_age) else '{}'::jsonb end;
  end if;
  return jsonb_build_object('seq', p_seq, 'rowVersion', v_row)
    -- B2-1: only when this save changed the stored age.
    || case when v_draft_from is not null
            then jsonb_build_object('ageYears', v_age_after,
                   'draftRowVersion', jsonb_build_object('from', v_draft_from, 'to', v_draft.row_version))
            else '{}'::jsonb end;
end;
$$;
revoke all on function authz.traveller_identity_write(uuid, integer, integer, jsonb, text, text)
  from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. The passenger drawer (replaces 20261210000100:190)
-- ===========================================================================

create or replace function public.traveller_identity_save(p_deal_id uuid, p_seq integer, p_expected_row_version integer, p_fields jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  -- B1R2 (20261228000400): one writer; the passenger drawer routes as the draft's editor when the caller may edit the draft.
  return authz.traveller_identity_write(p_deal_id, p_seq, p_expected_row_version, p_fields,
    case when authz.can_edit_booking_draft(p_deal_id) then 'editor' else 'desk' end, null);
end;
$$;

-- The same command for a form that names the passenger it showed (new signature). No argument has a
-- default, so a call by name with the four older arguments reaches the function above and never this one.
create function public.traveller_identity_save(p_deal_id uuid, p_seq integer, p_expected_row_version integer, p_fields jsonb,
  p_shown_name text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  return authz.traveller_identity_write(p_deal_id, p_seq, p_expected_row_version, p_fields,
    case when authz.can_edit_booking_draft(p_deal_id) then 'editor' else 'desk' end, p_shown_name);
end;
$$;
revoke all on function public.traveller_identity_save(uuid, integer, integer, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function public.traveller_identity_save(uuid, integer, integer, jsonb, text) to authenticated;

-- ===========================================================================
-- 4. The Visa work page row (replaces 20261202000140:585)
-- ===========================================================================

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
       or (v_pass is not null and v_pass !~ '^[A-Z0-9]{6,15}$')
       -- B1R2 (20261228000400): known when on the live list or held as an accepted passenger by the open draft.
       or not (v_trav.id is not null
               or exists (select 1 from authz.booking_draft_passenger_images m
                          where m.deal_id = v_app.deal_id and m.seq = v_app.traveller_seq and m.kind = 'touched')) then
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
    -- B1R2 (20261228000400): the accepted passport row, as the page shows it.
    select * into v_ident from authz.traveller_identity_current(v_app.deal_id, v_app.traveller_seq);
    if v_ident.passport_number is distinct from v_pass then
      -- Same rules and audit row as the booking form (traveller_identity_save).
      -- B1R2 (20261228000400): the Visa work page always routes as a desk.
      perform authz.traveller_identity_write(v_app.deal_id, v_app.traveller_seq, coalesce(v_ident.row_version, 0),
        jsonb_strip_nulls(jsonb_build_object(
          'dateOfBirth', to_char(v_ident.date_of_birth, 'YYYY-MM-DD'), 'nationality', v_ident.nationality,
          'passportExpiry', to_char(v_ident.passport_expiry, 'YYYY-MM-DD')))
        || jsonb_build_object('passportNumber', v_pass), 'desk', null);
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

-- ===========================================================================
-- 5. The four desk passport readers
-- ===========================================================================

-- Replaces 20261202000120:207.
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
        -- B1R2 (20261228000400): the accepted passenger's passport row.
        from (select 1) o left join authz.traveller_identity_current(a.deal_id, a.traveller_seq) x on true
        where exists (select 1 from public.deal_travellers dt where dt.deal_id = a.deal_id and dt.seq = a.traveller_seq)
           or exists (select 1 from authz.booking_draft_passenger_images m
                      where m.deal_id = a.deal_id and m.seq = a.traveller_seq and m.kind = 'touched')) end,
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

-- Replaces 20261119000500:470.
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
         from authz.traveller_identity_current(t.deal_id, q.seq) x  -- B1R2 (20261228000400)
         ), 'null'::jsonb) end) else '{}'::jsonb end
    order by q.seq), '[]'::jsonb)
  from seqs q
  cross join t
  left join public.visa_applications a on a.task_id = t.id and a.traveller_seq = q.seq
  left join public.booking_version_travellers s on s.booking_version_id = t.cur and s.seq = q.seq
  left join public.staff_profiles rp on rp.user_id = a.documents_returned_by
$$;

-- Replaces 20261201000120:196.
create or replace function authz.flight_travellers_json(p_task uuid, p_version uuid, p_identity boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('seq', s.seq, 'fullName', s.full_name, 'type', s.traveller_type,
      'ageYears', s.age_years, 'specialNeeds', s.special_needs)
    || case when p_identity and authz.can_read_traveller_identity(t.deal_id, s.seq) then coalesce((
         select jsonb_build_object('identity', jsonb_build_object('dateOfBirth', to_char(x.date_of_birth, 'YYYY-MM-DD'),
           'nationality', x.nationality, 'passportNumber', x.passport_number,
           'passportExpiry', to_char(x.passport_expiry, 'YYYY-MM-DD')))
         from authz.traveller_identity_current(t.deal_id, s.seq) x),  -- B1R2 (20261228000400)
         jsonb_build_object('identity', jsonb_build_object('dateOfBirth', null, 'nationality', null, 'passportNumber', null,
           'passportExpiry', null)))
       else '{}'::jsonb end
    order by s.seq), '[]'::jsonb)
  from public.fulfilment_tasks t
  join public.booking_version_travellers s on s.booking_version_id = p_version
  where t.id = p_task and s.seq = any (authz.item_participant_seqs(t.service_item_id, p_version))
$$;

-- Replaces 20261119000300:1816.
create or replace function authz.task_participants_json(p_task uuid, p_identity boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('seq', s.seq, 'fullName', s.full_name, 'type', s.traveller_type,
      'ageYears', s.age_years, 'specialNeeds', s.special_needs)
    || case when p_identity and authz.can_read_traveller_identity(t.deal_id, s.seq) then coalesce((
         select jsonb_build_object('dateOfBirth', to_char(x.date_of_birth, 'YYYY-MM-DD'), 'nationality', x.nationality,
           'passportNumber', x.passport_number, 'passportExpiry', to_char(x.passport_expiry, 'YYYY-MM-DD'))
         from authz.traveller_identity_current(t.deal_id, s.seq) x),  -- B1R2 (20261228000400)
         jsonb_build_object('dateOfBirth', null, 'nationality', null, 'passportNumber', null, 'passportExpiry', null))
       else '{}'::jsonb end
    order by s.seq), '[]'::jsonb)
  from public.fulfilment_tasks t
  join public.booking_version_travellers s on s.booking_version_id = authz.task_current_version(t.id)
  where t.id = p_task
    and s.seq = any (authz.item_participant_seqs(t.service_item_id, authz.task_current_version(t.id)))
$$;

commit;
