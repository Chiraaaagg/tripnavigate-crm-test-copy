-- TripNavigate CRM - Speed work, part E, 1 of 3: public.booking_form_get asks each
-- permission once and reads the Deal, its Bitrix portal, the identity rows and the
-- hotel id of an item once.
--
-- Same answer, byte for byte, for every caller: tests/db/speed-book-readers.test.ts
-- holds the old body next to this one and compares them. Every permission rule is
-- still the existing function; this file only stops asking the same question again
-- (a stable function gives one answer within one call, so asking once is enough).
--
-- Replaced (same signature, attributes, owner and grants):
--   public.booking_form_get(uuid): 20261204000130_supplier_master_reads.sql:449-605
-- Still asked per row, on purpose: authz.can_read_traveller_identity for a traveller
-- with an identity row, and authz.service_item_file_viewer for a flight. Both rules
-- take the row, and guard passport data and files.
--
-- Nothing else depends on this file; it can go live or be undone alone.
-- Undo (forward-only): a NEW migration with the body from the lines named above.

begin;
set local lock_timeout = '15s';

create or replace function public.booking_form_get(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ver public.booking_versions;
  v_result jsonb;
  v_billing public.customer_billing_profiles;
  v_id_proof_view boolean;  -- B1.2
  -- Speed part E: one answer per rule and one read per row, used below.
  v_can_edit boolean;
  v_can_confirm boolean;
  v_commercial boolean;
  v_id_proof_can_edit boolean;
  v_deal record;
  v_portal record;
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_deal_id is null then
    return null;
  end if;
  v_can_edit := authz.can_edit_booking_draft(p_deal_id);
  if v_can_edit is not true then
    v_can_confirm := authz.can_confirm_booking(p_deal_id);
  end if;
  if not (v_can_edit or v_can_confirm) then
    return null;
  end if;
  v_ver := authz.deal_current_version(p_deal_id);
  -- An editor's right to confirm is shown for a draft only ('canConfirm' below).
  if v_can_edit and coalesce(v_ver.status, 'draft') = 'draft' then
    v_can_confirm := authz.can_confirm_booking(p_deal_id);
  end if;
  v_commercial := authz.can_read_deal_commercial(p_deal_id);
  v_id_proof_can_edit := authz.id_proof_can_edit(p_deal_id);
  select d.removed_at, d.source_system, d.source_portal, d.source_deal_id into v_deal
  from public.deals d where d.id = p_deal_id;
  -- The Bitrix portal of an imported Deal (one row per portal member id); no row otherwise.
  select c.portal_domain, c.enabled and c.bitrix_id_proof_copy as copies_id_proofs into v_portal
  from public.integration_intake_config c
  where c.portal_member_id = v_deal.source_portal and v_deal.source_system = 'bitrix' and v_deal.source_deal_id is not null;
  select * into v_billing from public.customer_billing_profiles b where b.deal_id = p_deal_id;
  -- B1.2: identity-proof viewer (DEC-41), never on a Deal removed by the sync (review D3-4, D3-8).
  v_id_proof_view := authz.id_proof_viewer_role(p_deal_id) is not null and v_deal.removed_at is null;

  v_result := jsonb_build_object(
    'dealId', p_deal_id,
    'canEdit', coalesce(v_ver.status, 'draft') = 'draft' and v_can_edit,
    'canConfirm', v_ver.status = 'draft' and v_can_confirm,
    -- Review A3: may see and edit the selling price and payment plan.
    'canEditCommercials', v_commercial,
    'serviceItemsEnabled', authz.service_items_enabled(),
    'visaPassportTasksEnabled', authz.visa_passport_tasks_enabled(),
    'dealNotActive', authz.deal_not_active(p_deal_id),
    'version', case when v_ver.id is null then null else jsonb_build_object(
      'versionId', v_ver.id, 'versionNo', v_ver.version_no, 'status', v_ver.status, 'serviceType', v_ver.service_type,
      'rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash, 'updatedAt', v_ver.updated_at,
      'updatedByName', (select p.display_name from public.staff_profiles p where p.user_id = v_ver.updated_by),
      'confirmedAt', v_ver.confirmed_at,
      'formRules', v_ver.form_rules) end,
    -- Booking form: party counts.
    'party', case when v_ver.id is null then null
                  else jsonb_build_object('total', v_ver.pax_total, 'children', v_ver.children_count,
                                          'infants', v_ver.infants_count,
                                          'adults', v_ver.adults_count) end,  -- VN
    'coverage', case when v_ver.id is null then null else authz.bf_hotel_coverage(v_ver.id) end,
    'itemFilesCanEdit', v_id_proof_can_edit,
    'trip', jsonb_build_object('destination', v_ver.trip_destination, 'scope', v_ver.trip_scope,
      'start', to_char(v_ver.trip_start, 'YYYY-MM-DD'), 'end', to_char(v_ver.trip_end, 'YYYY-MM-DD')),
    'contacts', (select jsonb_build_object('contactName', c.contact_name, 'mobile', c.mobile, 'email', c.email,
        'contactConfirmed', c.contact_confirmed, 'confirmedAt', c.confirmed_at,
        'confirmedByName', (select p.display_name from public.staff_profiles p where p.user_id = c.confirmed_by),
        'bookingFor', c.booking_for, 'payerDifferent', c.payer_different, 'payerName', c.payer_name,
        'customerType', c.customer_type, 'market', c.market)
      from public.booking_version_contacts c where c.booking_version_id = v_ver.id),
    'billing', case when v_billing.deal_id is null
      then jsonb_build_object('status', 'none', 'prefillSource', null, 'rowVersion', 0)
      else jsonb_build_object('status', v_billing.status, 'prefillSource', v_billing.prefill_source,
        'rowVersion', v_billing.row_version, 'billingName', v_billing.billing_name,
        'addressLine1', v_billing.address_line1, 'addressLine2', v_billing.address_line2, 'city', v_billing.city,
        'stateCode', v_billing.state_code, 'postalCode', v_billing.postal_code, 'gstin', v_billing.gstin,
        -- Booking form: Bill To.
        'billToType', v_billing.bill_to_type, 'contactPerson', v_billing.contact_person, 'phone', v_billing.phone,
        'email', v_billing.email, 'gstStatus', v_billing.gst_status, 'gstReason', v_billing.gst_reason,
        'verifiedByName', (select p.display_name from public.staff_profiles p where p.user_id = v_billing.verified_by),
        'verifiedAt', v_billing.verified_at,
        -- VN: the bill-to party this billing was copied from (reference) and its current check state.
        'partyId', v_billing.party_id,
        'partyCheckStatus', (select cp.check_status from public.customer_parties cp where cp.id = v_billing.party_id)) end,
    'travellers', coalesce((
      select jsonb_agg(jsonb_build_object('travellerId', t.id, 'seq', t.seq, 'fullName', t.full_name, 'type', t.traveller_type,
          'ageYears', t.age_years, 'specialNeeds', t.special_needs,
          'specialRequests', to_jsonb(t.special_requests),  -- VN
          -- Without an identity row the answer is null for everybody, so the rule is asked
          -- only for a traveller who has one.
          'identity', case when x.traveller_id is null then null
                           when authz.can_read_traveller_identity(p_deal_id, t.seq)
                           then authz.booking_identity_json(p_deal_id, t.seq, null)
                                -- Booking form: passenger extras (live identity row); VN extraPhones.
                                || jsonb_build_object('dateOfMarriage', to_char(x.date_of_marriage, 'YYYY-MM-DD'),
                                     'phone', x.phone, 'email', x.email, 'extraPhones', to_jsonb(x.extra_phones)) end)
          -- B1.2: identity proofs of this traveller, only for identity-proof viewers (DEC-41).
          || case when v_id_proof_view
                  then jsonb_build_object('idProofs', authz.traveller_id_proofs_json(t.id)) else '{}'::jsonb end
          order by t.seq)
      from public.deal_travellers t
      left join public.traveller_identities x on x.traveller_id = t.id
      where t.deal_id = p_deal_id), '[]'::jsonb),
    'items', coalesce((
      -- BF2 (review round 1): the Purchase budget for commercial readers only.
      select jsonb_agg(authz.service_item_json(i.id, v_ver.id, v_commercial)
          || jsonb_build_object('participants', to_jsonb(authz.item_participant_seqs(i.id, v_ver.id)))
          -- Accounts phase 2 (20261204000130, LD22): hotel items carry the catalogue hotel id (kept in a
          -- column, not in facts; item-level key because readers parse hotel facts with a fixed key list).
          || case when i.service_type = 'hotel' then jsonb_build_object('catalogueHotelId', f.catalogue_hotel_id) else '{}'::jsonb end
          -- Booking form: supplier estimate (commercial readers) and item files (file viewers).
          || case when v_commercial
                  then jsonb_build_object('estimate', authz.bf_estimate_json(i.id, v_ver.id)) else '{}'::jsonb end
          || case when i.service_type = 'flight' and authz.service_item_file_viewer(i.id) is not null
                  then jsonb_build_object('files', authz.service_item_files_json(i.id)) else '{}'::jsonb end
          order by i.item_no)
      from public.service_items i
      left join public.service_item_facts f on f.service_item_id = i.id and f.booking_version_id = v_ver.id
      where i.deal_id = p_deal_id), '[]'::jsonb),
    'evidence', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'kind', e.kind, 'fileName', e.file_name, 'mime', e.mime,
          'sizeBytes', e.size_bytes, 'status', e.status, 'uploadedByYou', e.uploaded_by = (select auth.uid()),
          'createdAt', e.created_at, 'storedAt', e.stored_at) order by e.created_at, e.id)
      from public.booking_evidence e where e.version_id = v_ver.id and e.status <> 'removed'), '[]'::jsonb));

  if v_commercial then
    v_result := v_result
      || jsonb_build_object('commercials', (select jsonb_build_object(
           'listPricePaise', c.list_price_paise::text, 'discountPaise', c.discount_paise::text,
           'sellingTotalPaise', c.selling_total_paise::text)
         from public.booking_version_commercials c where c.version_id = v_ver.id))
      || jsonb_build_object('plan', coalesce((
           select jsonb_agg(jsonb_build_object('seq', p.seq, 'label', p.label, 'amountPaise', p.amount_paise::text,
             'dueDate', to_char(p.due_date, 'YYYY-MM-DD')) order by p.seq)
           from public.booking_version_instalments p where p.booking_version_id = v_ver.id), '[]'::jsonb))
      -- Booking form: per-person prices (commercial readers only; absent otherwise).
      || case when v_ver.id is null then '{}'::jsonb else jsonb_build_object('prices', authz.bf_prices_json(v_ver.id)) end
      -- BF2: typed total fare per person of all flights (commercial readers only; null = none typed).
      || case when v_ver.id is null then '{}'::jsonb
              else jsonb_build_object('flightFareTotals', authz.bf2_flight_fare_totals_json(v_ver.id)) end;
  end if;
  -- B1.2: identity-proof limits as the commands enforce them, and whether the
  -- caller may attach or remove proofs now (also after submission).
  v_result := v_result || jsonb_build_object('idProofLimits',
    jsonb_build_object('maxFilesPerTraveller', 4, 'maxBytes', authz.id_proof_max_bytes()),
    'idProofCanEdit', v_id_proof_can_edit,
    'idProofCanRemove', authz.id_proof_can_remove(p_deal_id));
  -- B1.2 (quotations): the accepted quotation version this draft came from (null otherwise).
  v_result := v_result || jsonb_build_object('sourceQuotation', (
    select jsonb_build_object('quotationId', q.id, 'reference', q.reference, 'versionId', qv.id, 'versionNo', qv.version_no,
      'acceptedAt', qv.accepted_at, 'acceptedTierKey', qv.accepted_tier, 'acceptanceEvidenceId', qv.acceptance_evidence_id)
    from public.quotation_versions qv join public.quotations q on q.id = qv.quotation_id
    where qv.id = v_ver.source_quotation_version_id));
  -- B1.2 0600: Bitrix values for "Use Bitrix values" (DEC-36); the caller is a booking editor or acceptor.
  v_result := v_result || jsonb_build_object('prefill', authz.prefill_view('deal', p_deal_id, 'booking_version', v_ver.id,
    v_commercial));
  -- VN: trip facts from Bitrix and their source per field.
  v_result := v_result || jsonb_build_object('tripFacts', authz.vn_trip_facts_json(p_deal_id, v_ver.id));
  -- BF2: the Deal's page in Bitrix ("Open the Deal in Bitrix"); null for a Deal not imported from Bitrix.
  v_result := v_result || jsonb_build_object('bitrixDealHref',
    'https://' || v_portal.portal_domain || '/crm/deal/details/' || v_deal.source_deal_id::text || '/');
  -- BF2 (ruling D5, review round 1): an ID proof stored now would also be copied to
  -- the Bitrix Deal (same rule as authz.id_proof_copy_enqueue, 20261120000700).
  v_result := v_result || jsonb_build_object('idProofCopyApplies',
    coalesce(v_portal.copies_id_proofs and v_deal.removed_at is null, false));
  -- Visa build (20261202000200) (QB1): the highest traveller number this Deal ever used;
  -- the form numbers new passengers above it.
  v_result := v_result || jsonb_build_object('travellerSeqHigh', authz.deal_traveller_seq_high(p_deal_id));
  -- Accounts phase (20261203000100): adults need a stored ID proof unless the
  -- version the form shows is flight-only (true without a version or services).
  v_result := v_result || jsonb_build_object('idProofRequired', not authz.version_flight_only(v_ver.id));
  return v_result;
end;
$$;

commit;
