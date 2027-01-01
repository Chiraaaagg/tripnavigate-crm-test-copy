-- TripNavigate CRM - Speed work, part E, 2 of 3: public.booking_panel asks each
-- permission once, works out the changed fields of an open revision once, and no
-- longer builds the travellers and the two rights of authz.deal_services_json that
-- it threw away.
--
-- Same answer, byte for byte, for every caller: tests/db/speed-book-readers.test.ts
-- holds the old body next to this one and compares them. Every permission rule is
-- still the existing function; this file only stops asking the same question again
-- (a stable function gives one answer within one call, so asking once is enough).
--
-- New: authz.deal_services_rows(uuid, text[]), the part of authz.deal_services_json
--   both readers use. No grant to any API role.
-- Replaced (same signature, attributes, owner and grants):
--   authz.deal_services_json(uuid): 20261119000300_b11_revision.sql:972-1033
--   public.booking_panel(uuid): 20261119000300_b11_revision.sql:1936-2070
--
-- Nothing else depends on this file; it can go live or be undone alone.
-- Undo (forward-only): a NEW migration with both bodies from the lines named above;
-- authz.deal_services_rows is then unused.

begin;
set local lock_timeout = '15s';

-- The services a scope covers, taken out of authz.deal_services_json so that the
-- booking panel can read them without the parts it does not show. It decides
-- nothing: p_scope is the answer of authz.deal_services_scope (null = every
-- service), and the caller has already refused an empty scope.
create function authz.deal_services_rows(p_deal uuid, p_scope text[],
  out o_version public.booking_versions, out o_items jsonb, out o_progress jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_full boolean := p_scope is null;
begin
  -- B1.1 revision: editors see the working version (an open revision);
  -- department readers the accepted one.
  if v_full then
    o_version := authz.deal_current_version(p_deal);
  else
    o_version := authz.deal_accepted_or_draft_version(p_deal);
  end if;
  select coalesce(jsonb_agg(authz.service_item_json(i.id, o_version.id, v_full or i.department = any (p_scope))
           || case when v_full then jsonb_build_object('participants',
                to_jsonb(authz.item_participant_seqs(i.id, o_version.id))) else '{}'::jsonb end
           order by i.item_no), '[]'::jsonb)
  into o_items
  from public.service_items i
  where i.deal_id = p_deal and (v_full or i.department = any (p_scope));
  o_progress := authz.deal_progress_json(p_deal, p_scope);
end;
$$;
revoke all on function authz.deal_services_rows(uuid, text[]) from public, anon, authenticated, service_role;

create or replace function authz.deal_services_json(p_deal uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_scope text[];
  v_ver public.booking_versions;
  v_full boolean;
  v_rows record;
  v_needed integer[];
begin
  if p_deal is null or not authz.session_ok() then
    return null;
  end if;
  v_scope := authz.deal_services_scope(p_deal);
  if v_scope is not null and cardinality(v_scope) = 0 then
    return null;
  end if;
  v_full := v_scope is null;
  select r.o_version, r.o_items, r.o_progress into v_rows from authz.deal_services_rows(p_deal, v_scope) r;
  v_ver := v_rows.o_version;
  if v_full and v_ver.id is not null then
    v_needed := authz.b11_identity_needed_seqs(v_ver.id);
  end if;
  return jsonb_build_object(
    'dealId', p_deal,
    'version', case when v_ver.id is null then null else jsonb_build_object(
      'versionId', v_ver.id, 'versionNo', v_ver.version_no, 'status', v_ver.status, 'rowVersion', v_ver.row_version,
      'contentHash', v_ver.content_hash, 'serviceType', v_ver.service_type,
      -- B1.1
      'trip', jsonb_build_object('destination', v_ver.trip_destination, 'scope', v_ver.trip_scope,
        'start', to_char(v_ver.trip_start, 'YYYY-MM-DD'), 'end', to_char(v_ver.trip_end, 'YYYY-MM-DD'))) end,
    'items', v_rows.o_items,
    'progress', v_rows.o_progress,
    'canEdit', v_full and coalesce(v_ver.status, 'draft') = 'draft' and authz.can_edit_booking_draft(p_deal),
    'canConfirm', v_full and v_ver.status = 'draft' and authz.can_confirm_booking(p_deal))
  || case when v_full then jsonb_build_object('travellers', coalesce((
       select jsonb_agg(jsonb_build_object('fullName', t.full_name, 'type', t.traveller_type, 'seq', t.seq,
           -- B1.1
           'ageYears', t.age_years, 'specialNeeds', t.special_needs,
           'identityStatus', case
             when not (t.seq = any (coalesce(v_needed, '{}'::integer[]))) then 'not_needed'
             when x.traveller_id is null or (x.date_of_birth is null and x.nationality is null) then 'missing'
             when x.date_of_birth is null or x.nationality is null or x.passport_number is null or x.passport_expiry is null then 'partial'
             else 'complete' end)
         order by t.seq)
       from public.deal_travellers t
       left join public.traveller_identities x on x.traveller_id = t.id
       where t.deal_id = p_deal), '[]'::jsonb))
     else '{}'::jsonb end;
end;
$$;

create or replace function public.booking_panel(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_version jsonb;
  v_readiness jsonb;
  v_issues text[];
  v_evidence jsonb;
  v_task jsonb;
  v_can_edit boolean;
  v_can_confirm boolean;
  v_items jsonb;
  v_progress jsonb;
  -- B1.1 revision
  v_revision public.booking_versions%rowtype;
  v_review public.accounts_booking_reviews%rowtype;
  v_editor boolean;
  v_review_json jsonb;
  v_revision_json jsonb;
  v_can_revise boolean := false;
  -- Speed part E: one answer per rule, used below.
  v_edit boolean;
  v_confirm boolean;
  v_evidence_visible boolean;
  v_scope text[];
  v_not_active boolean;
  v_items_enabled boolean;
  v_changed text[];
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Purchase role holders and non-readers get null (Purchase uses purchase_task_*).
  if p_deal_id is null or not authz.can_read_booking(p_deal_id) then
    return null;
  end if;

  select * into v_ver from public.booking_versions v
  where v.deal_id = p_deal_id and v.status in ('draft', 'confirmed')  -- B1.1 revision
  order by (v.status = 'confirmed') desc, v.version_no desc
  limit 1;
  v_evidence_visible := authz.can_read_booking_evidence(p_deal_id);
  v_scope := authz.deal_services_scope(p_deal_id);
  v_not_active := authz.deal_not_active(p_deal_id);
  v_items_enabled := authz.service_items_enabled();

  if v_ver.id is not null then
    v_version := jsonb_build_object(
      'versionId', v_ver.id,
      'versionNo', v_ver.version_no,
      'status', v_ver.status,
      'rowVersion', v_ver.row_version,
      'contentHash', v_ver.content_hash,
      'facts', authz.booking_facts_json(v_ver.id),
      -- B1
      'serviceType', v_ver.service_type,
      'confirmedAt', v_ver.confirmed_at,
      'confirmedByName', (select p.display_name from public.staff_profiles p where p.user_id = v_ver.confirmed_by));
    if authz.can_read_deal_commercial(p_deal_id) then
      v_version := v_version || jsonb_build_object('sellingTotalPaise',
        (select c.selling_total_paise::text from public.booking_version_commercials c where c.version_id = v_ver.id));
    end if;
    if v_ver.status = 'draft' then
      v_issues := authz.booking_issues_for_viewer(v_ver.id);
      v_readiness := jsonb_build_object('ready', cardinality(v_issues) = 0, 'issues', to_jsonb(v_issues),
        'contentHash', v_ver.content_hash);
    end if;
    select coalesce(jsonb_agg(jsonb_build_object(
        'id', e.id,
        'kind', e.kind,
        'fileName', e.file_name,
        'mime', e.mime,
        'sizeBytes', e.size_bytes,
        'status', e.status,
        'uploadedByYou', e.uploaded_by = (select auth.uid()),
        'createdAt', e.created_at,
        'storedAt', e.stored_at) order by e.created_at, e.id), '[]'::jsonb)
    into v_evidence
    from public.booking_evidence e
    where e.version_id = v_ver.id and e.status <> 'removed'
      and v_evidence_visible;  -- A4 M2
    -- B1: the first task of the version (the hotel task for hotel versions);
    -- only for full booking readers (review E6: a department-scoped viewer
    -- gets its own tasks through services[], never another department's).
    if v_scope is null then
      select jsonb_build_object('taskId', t.id, 'status', t.status, 'assigneeName', p.display_name)
      into v_task
      from public.fulfilment_tasks t
      join public.service_items i on i.id = t.service_item_id
      left join public.staff_profiles p on p.user_id = t.assignee_user_id
      where t.booking_version_id = v_ver.id
         or t.service_item_id in (select f.service_item_id from public.service_item_facts f where f.booking_version_id = v_ver.id)
      order by i.item_no, t.created_at
      limit 1;
    end if;
  end if;

  -- The right to confirm matters on a draft, and on an accepted booking for a caller who cannot edit.
  v_edit := authz.can_edit_booking_draft(p_deal_id);
  if v_ver.status = 'draft' or (v_ver.status = 'confirmed' and v_edit is not true) then
    v_confirm := authz.can_confirm_booking(p_deal_id);
  end if;
  v_can_edit := coalesce(v_ver.status, 'draft') = 'draft' and v_edit;
  v_can_confirm := v_ver.status = 'draft' and v_confirm;
  -- The services and progress of authz.deal_services_json, without the parts this answer does not hold.
  -- An empty scope shows no service, and the progress of the whole Deal.
  if v_scope is null or cardinality(v_scope) > 0 then
    select r.o_items, r.o_progress into v_items, v_progress from authz.deal_services_rows(p_deal_id, v_scope) r;
  else
    v_items := '[]'::jsonb;
    v_progress := authz.deal_progress_json(p_deal_id, null);
  end if;

  -- B1.1 revision: Accounts review state for editors and acceptors (reason
  -- only when it was shared with Sales), the open revision and "Fix this booking".
  v_editor := v_edit or v_confirm;
  if v_editor and v_ver.status = 'confirmed' then
    select * into v_review from public.accounts_booking_reviews rv where rv.booking_version_id = v_ver.id;
    v_review_json := jsonb_build_object('status', coalesce(v_review.status, 'pending'), 'reviewedAt', v_review.reviewed_at,
      'reason', case when v_review.status = 'returned' and v_review.reason_shared_with_sales then v_review.return_reason end,
      'reasonHidden', coalesce(v_review.status = 'returned' and not v_review.reason_shared_with_sales, false));
    select * into v_revision from public.booking_versions v
    where v.revises_version_id = v_ver.id and v.status = 'draft';
    if v_revision.id is not null then
      v_changed := authz.revision_changed_fields(v_revision.id);
      v_revision_json := jsonb_build_object('versionId', v_revision.id, 'versionNo', v_revision.version_no,
        'rowVersion', v_revision.row_version, 'contentHash', v_revision.content_hash, 'changeClass', v_revision.change_class,
        'changedFields', to_jsonb(v_changed),
        'allowedClasses', to_jsonb(authz.revision_allowed_classes(v_changed)),
        'readiness', jsonb_build_object('issues', to_jsonb(authz.booking_issues_for_viewer(v_revision.id))));
    end if;
    v_can_revise := v_ver.service_type = 'package' and v_review.status = 'returned' and v_revision.id is null
      and v_edit and not authz.deal_committed(p_deal_id)
      and not v_not_active and v_items_enabled;
  end if;

  return jsonb_build_object(
    'dealId', p_deal_id,
    'canEdit', coalesce(v_can_edit, false),
    'canConfirm', coalesce(v_can_confirm, false),
    'gate', jsonb_build_object(
      'realBookingEnabled', coalesce((select s.real_booking_enabled from public.booking_settings s where s.id), false),
      'environment', authz.deployment_environment()),
    'version', v_version,
    'readiness', v_readiness,
    'evidence', coalesce(v_evidence, '[]'::jsonb),
    -- Re-review M-NEW-1: tells the UI the list was withheld, not empty.
    'evidenceVisible', v_evidence_visible,
    'task', v_task,
    -- Stage 7: the Deal is lost or rejected in Bitrix, so a new booking cannot be started.
    'dealNotActive', v_not_active,
    -- B1
    'services', v_items,
    'progress', v_progress,
    'serviceItemsEnabled', v_items_enabled,
    -- B1.1 revision
    'accountsReview', v_review_json,
    'revision', v_revision_json,
    'canRevise', v_can_revise);
end;
$$;

commit;
