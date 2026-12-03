-- TripNavigate CRM - declutter: the quotation and itinerary purge command (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-contract.md
-- section 6.1 and build-plan.md section 4 (records: the purge is release step
-- 9, run by the owner's Super Admin with an approval reason). This migration
-- only creates the command; no migration ever runs it.
--
-- What changes:
--   1. public.admin_purge_quotations(p_confirm text, p_reason text,
--      p_dry_run boolean default true) returns jsonb
--        { dryRun, quotations, quotationVersions, itineraries, referralDrafts,
--          files, bookingLinksCleared,
--          linkedBookings: [{ bookingVersionId, dealId, dealReference,
--                             versionNo, status }],
--          storageObjects: [{ bucket, path }] }
--      Super Admin only (authz.can_switch_live_settings(null): an active Super
--      Admin at aal2), and a Super Admin of every company that owns a row to
--      remove or a booking whose quotation link is cleared. p_confirm must
--      equal 'DELETE QUOTATIONS AND ITINERARIES' and the reason must be 10 to
--      300 characters after trimming, on every call
--      (a dry run too). A dry run (the default) counts and lists only; it
--      changes nothing and writes no audit row. linkedBookings lists every
--      booking version (draft, confirmed or superseded) that points at a
--      quotation version, so the owner sees them before the real run.
--      A real run, in this one transaction:
--        - clears the quotation link (source_quotation_version_id,
--          source_quotation_hash, source_accepted_tier) on EVERY booking
--          version that has one, draft, confirmed or superseded (owner
--          decision, lead message 3 December 2026: old quotations are deleted,
--          every booking is kept). Nothing else on a booking changes; a
--          confirmed version keeps its content hash (authz.booking_versions_hash
--          keeps the hash of a version that is not a draft). On a draft the
--          readiness codes quote_acceptance_stale, quote_details_changed and
--          quote_party_differs can no longer fire and acceptance_missing
--          applies;
--        - deletes, in dependency order: quotation conversion items and
--          conversions; quotation lines, tier money, instalments, tiers,
--          items and contacts; itinerary differences, difference runs, fact
--          drafts, rendered documents, render jobs, source files and
--          documents (every itinerary, of a quotation or of a Deal);
--          quotation evidence, versions and quotations; referral draft links
--          and referral drafts;
--        - writes one audit row admin.quotations_purged (the person, the
--          reason, the counts and the company ids); audit history, the outbox,
--          the prefill history (no foreign key to these rows) and the
--          quotation and referral counters are never touched.
--      A second run returns zeros.
--      The append-only guard triggers of the 20 tables, and the two
--      booking_versions guards that refuse edits of a confirmed version
--      (booking_versions_a_guard) or of a submitted change version
--      (booking_versions_c_change_guard), are disabled for this work and
--      enabled again before the command returns (ALTER TABLE in this
--      transaction: other sessions wait; an error rolls everything back,
--      triggers included).
--   2. The foreign key quotation_versions_evidence_fk (versions -> their
--      acceptance evidence; evidence also points back to its version) becomes
--      DEFERRABLE INITIALLY IMMEDIATE, so the command can defer it for the two
--      deletes of that cycle. Every other statement keeps the immediate check.
--
-- Stored files: Supabase refuses direct deletes from storage.objects, so the
-- command cannot remove the files. storageObjects lists every object the
-- removed rows pointed at (bucket quotation-evidence and itinerary-sources for
-- files not marked removed, rendered-documents for every render); the server
-- route that calls the command deletes them through the Storage API after a
-- successful real run (reported to the lead). files counts those rows.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input with hint confirm |
-- reason; 55P03 purge_busy (a table stayed locked for 5 seconds).
-- Rollback (forward-only): a NEW migration revoking execute on the command.
-- The deferrable foreign key behaves exactly as before for every statement
-- that does not defer it.
--
-- Apply history: written 3 December 2026 (linked bookings kept and listed: lead
-- decision the same day); run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. The evidence cycle may be checked at the end of the purge
-- ===========================================================================

alter table public.quotation_versions
  alter constraint quotation_versions_evidence_fk deferrable initially immediate;

-- ===========================================================================
-- 2. The command
-- ===========================================================================

create function public.admin_purge_quotations(p_confirm text, p_reason text, p_dry_run boolean default true)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  c_confirm constant text := 'DELETE QUOTATIONS AND ITINERARIES';
  -- The append-only guards (20261120000200, 20261120000300, 20261120000500, 20261123000100).
  c_guards constant text[][] := array[
    ['quotations', 'quotations_a_guard'],
    ['quotation_versions', 'quotation_versions_a_guard'],
    ['quotation_version_tiers', 'quotation_version_tiers_a_guard'],
    ['quotation_version_items', 'quotation_version_items_a_guard'],
    ['quotation_version_contacts', 'quotation_version_contacts_a_guard'],
    ['quotation_evidence', 'quotation_evidence_a_guard'],
    ['quotation_conversions', 'quotation_conversions_a_guard'],
    ['quotation_conversion_items', 'quotation_conversion_items_a_guard'],
    ['quotation_version_lines', 'quotation_version_lines_a_guard'],
    ['quotation_version_tier_money', 'quotation_version_tier_money_a_guard'],
    ['quotation_version_instalments', 'quotation_version_instalments_a_guard'],
    ['itinerary_documents', 'itinerary_documents_a_guard'],
    ['itinerary_source_files', 'itinerary_source_files_a_guard'],
    ['itinerary_fact_drafts', 'itinerary_fact_drafts_a_guard'],
    ['itinerary_difference_runs', 'itinerary_difference_runs_a_guard'],
    ['itinerary_fact_differences', 'itinerary_fact_differences_a_guard'],
    ['itinerary_render_jobs', 'itinerary_render_jobs_a_guard'],
    ['itinerary_rendered_documents', 'itinerary_rendered_documents_a_guard'],
    ['referral_drafts', 'referral_drafts_a_guard'],
    ['referral_draft_links', 'referral_draft_links_a_guard'],
    -- The booking guards (20261004000100:272, 20261205000630_change_apply.sql:127): the link is cleared on every version.
    ['booking_versions', 'booking_versions_a_guard'],
    ['booking_versions', 'booking_versions_c_change_guard']];
  v_reason text := btrim(coalesce(p_reason, ''));
  v_dry boolean := coalesce(p_dry_run, true);
  v_entities uuid[];
  v_timeout text;
  i integer;
  v_quotations integer;
  v_versions integer;
  v_itineraries integer;
  v_referrals integer;
  v_files integer;
  v_links integer;
  v_bookings jsonb;
  v_objects jsonb;
  v_counts jsonb;
begin
  if not authz.can_switch_live_settings(null) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_confirm is null or p_confirm <> c_confirm then
    raise exception 'invalid_input' using errcode = '22023', hint = 'confirm';
  end if;
  if char_length(v_reason) not between 10 and 300 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;

  -- A real run holds every table before it counts: nothing is added while it works.
  if not v_dry then
    v_timeout := current_setting('lock_timeout');
    begin
      perform set_config('lock_timeout', '5s', true);
      for i in 1 .. array_length(c_guards, 1) loop
        execute format('alter table public.%I disable trigger %I', c_guards[i][1], c_guards[i][2]);
      end loop;
      perform set_config('lock_timeout', v_timeout, true);
    exception when lock_not_available then
      raise exception 'purge_busy' using errcode = '55P03';
    end;
  end if;

  -- Every company that owns a row to remove: the caller is a Super Admin of each.
  v_entities := array(
    select e from (
      select q.legal_entity_id as e from public.quotations q
      union select d.legal_entity_id from public.itinerary_documents d
      union select r.legal_entity_id from public.referral_drafts r
      union select b.legal_entity_id from public.booking_versions b where b.source_quotation_version_id is not null) x
    order by e);
  if exists (select 1 from unnest(v_entities) as e where not authz.holds_active_role('super_admin', e)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  select count(*)::integer into v_quotations from public.quotations;
  select count(*)::integer into v_versions from public.quotation_versions;
  select count(*)::integer into v_itineraries from public.itinerary_documents;
  select count(*)::integer into v_referrals from public.referral_drafts;
  select coalesce(jsonb_agg(jsonb_build_object('bookingVersionId', b.id, 'dealId', b.deal_id, 'dealReference', d.reference,
           'versionNo', b.version_no, 'status', b.status) order by d.reference, b.version_no, b.id), '[]'::jsonb),
         count(*)::integer
  into v_bookings, v_links
  from public.booking_versions b
  join public.deals d on d.id = b.deal_id
  where b.source_quotation_version_id is not null;
  select coalesce(jsonb_agg(jsonb_build_object('bucket', o.bucket, 'path', o.path) order by o.bucket, o.path), '[]'::jsonb),
         count(*)::integer
  into v_objects, v_files
  from (select 'quotation-evidence' as bucket, e.object_path as path from public.quotation_evidence e where e.status <> 'removed'
        union all
        select 'itinerary-sources', f.object_path from public.itinerary_source_files f where f.status <> 'removed'
        union all
        select 'rendered-documents', r.object_path from public.itinerary_rendered_documents r) o;

  v_counts := jsonb_build_object(
    'quotations', v_quotations,
    'quotationVersions', v_versions,
    'itineraries', v_itineraries,
    'referralDrafts', v_referrals,
    'files', v_files,
    'bookingLinksCleared', v_links);

  if v_dry then
    return jsonb_build_object('dryRun', true) || v_counts
      || jsonb_build_object('linkedBookings', v_bookings, 'storageObjects', v_objects);
  end if;

  -- 1. Every booking version keeps everything except the quotation link.
  update public.booking_versions b
  set source_quotation_version_id = null, source_quotation_hash = null, source_accepted_tier = null
  where b.source_quotation_version_id is not null;

  -- 2. Conversions, then the rows that hang off a quotation version.
  delete from public.quotation_conversion_items;
  delete from public.quotation_conversions;
  delete from public.quotation_version_lines;
  delete from public.quotation_version_tier_money;
  delete from public.quotation_version_instalments;
  delete from public.quotation_version_tiers;
  delete from public.quotation_version_items;
  delete from public.quotation_version_contacts;

  -- 3. Itineraries (fact drafts and difference runs point at each other: unlink first).
  delete from public.itinerary_fact_differences;
  update public.itinerary_fact_drafts f set status = 'draft', ready_run_id = null where f.ready_run_id is not null;
  delete from public.itinerary_difference_runs;
  delete from public.itinerary_fact_drafts;
  delete from public.itinerary_rendered_documents;
  delete from public.itinerary_render_jobs;
  delete from public.itinerary_source_files;
  delete from public.itinerary_documents;

  -- 4. Quotations (accepted version and evidence point back: unlink, defer the evidence check).
  update public.quotations q set accepted_version_id = null where q.accepted_version_id is not null;
  set constraints public.quotation_versions_evidence_fk deferred;
  delete from public.quotation_evidence;
  delete from public.quotation_versions;
  set constraints public.quotation_versions_evidence_fk immediate;
  delete from public.quotations;

  -- 5. Referral drafts.
  delete from public.referral_draft_links;
  delete from public.referral_drafts;

  for i in 1 .. array_length(c_guards, 1) loop
    execute format('alter table public.%I enable trigger %I', c_guards[i][1], c_guards[i][2]);
  end loop;

  perform authz.write_audit('admin.quotations_purged',
    case when cardinality(v_entities) = 1 then v_entities[1] end, null, 'quotation_purge', null, v_reason,
    v_counts || jsonb_build_object('entityIds', to_jsonb(v_entities),
      'bookingVersionIds', coalesce((select jsonb_agg(x -> 'bookingVersionId') from jsonb_array_elements(v_bookings) x), '[]'::jsonb)));

  return jsonb_build_object('dryRun', false) || v_counts
    || jsonb_build_object('linkedBookings', v_bookings, 'storageObjects', v_objects);
end;
$$;
comment on function public.admin_purge_quotations(text, text, boolean) is
  'Declutter release step 9: removes every quotation, itinerary and referral draft (dry run by default). Super Admin only, with the confirmation words and a reason; one audit row admin.quotations_purged. Lists the stored files for the server to delete through the Storage API. Never run by a migration.';

-- ===========================================================================
-- 3. Privileges
-- ===========================================================================

revoke all on function public.admin_purge_quotations(text, text, boolean) from public, anon, authenticated, service_role;
grant execute on function public.admin_purge_quotations(text, text, boolean) to authenticated;

commit;
