-- TripNavigate CRM - declutter: the quotation and itinerary purge command (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-contract.md
-- section 6.1 and build-plan.md section 4 and release step 9 (the purge is
-- run by the owner's Super Admin with an approval reason). This migration
-- only creates the commands; no migration ever runs them.
--
-- What changes:
--   1. public.admin_purge_quotations(p_confirm text, p_reason text,
--      p_dry_run boolean default true) returns jsonb
--        { dryRun, completed, retry, quotations, quotationVersions,
--          itineraries, referralDrafts, files, bookingLinksCleared,
--          linkedBookings: [{ bookingVersionId, dealId, dealReference,
--                             versionNo, status }],
--          storageObjects: [{ bucket, path }],
--          kept: { quotations, quotationVersions, itineraries, referralDrafts,
--                  files, bookings: [{ bookingVersionId, dealId, dealReference,
--                                      versionNo, status, quotationId }] } }
--      Super Admin only (authz.can_switch_live_settings(null): an active Super
--      Admin at aal2), and a Super Admin of every company that owns a row to
--      remove, a booking that is listed or a stored file still to delete.
--      p_confirm must equal 'DELETE QUOTATIONS AND ITINERARIES' and the reason
--      must be 10 to 300 characters after trimming, on every call (a dry run
--      too). A dry run (the default) counts and lists only; it changes nothing
--      and writes no audit row.
--
--      What is kept (contract 6.1 and plan step 9: only booking DRAFTS lose
--      their link; review 1 finding R1-01, 4 December 2026): a quotation one of
--      whose versions is the source of a booking version that is not a draft
--      (confirmed, superseded or discarded) is kept whole, with its versions,
--      money, items, contacts, acceptance evidence, conversions and its
--      itineraries, and so are the stored files of those rows and the referral
--      draft it was made for. Those bookings keep their quotation link, so
--      authz.flight_deal_kind and every other read of the link answer exactly
--      as before for every confirmed Deal. The kept rows are counted in kept
--      and the bookings that keep them are listed in kept.bookings ("kept:
--      linked to a confirmed booking"). The owner decides about them at the
--      release; this command never touches them.
--
--      linkedBookings lists the booking DRAFTS that point at a quotation
--      version; bookingLinksCleared counts them. A first real run, in this one
--      transaction:
--        - records the run in public.quotation_purge_runs;
--        - saves the full list of stored files to delete (bucket and path, no
--          file content) in public.quotation_purge_files, status pending,
--          before any row goes (review 1 finding R1-03);
--        - clears the quotation link (source_quotation_version_id,
--          source_quotation_hash, source_accepted_tier) on those drafts only;
--          nothing else on a booking changes. The booking guards stay on, so a
--          version that is not a draft cannot be changed by this command. On
--          such a draft the readiness codes quote_acceptance_stale,
--          quote_details_changed and quote_party_differs can no longer fire and
--          acceptance_missing applies;
--        - deletes, in dependency order, every row that is not kept:
--          quotation conversion items and conversions; quotation lines, tier
--          money, instalments, tiers, items and contacts; itinerary
--          differences, difference runs, fact drafts, rendered documents,
--          render jobs, source files and documents (of a quotation, a Deal or a
--          referral draft); quotation evidence, versions and quotations;
--          referral draft links and referral drafts;
--        - writes one audit row admin.quotations_purged (the person, the
--          reason, the counts, the kept counts, the company ids, and for every
--          cleared draft its booking version id with the OLD link values:
--          quotation version id, quotation hash and accepted tier). Audit
--          history, the outbox, the prefill history (no foreign key to these
--          rows) and the quotation and referral counters are never touched.
--      Once a purge has run (a row in quotation_purge_runs; review 1 finding
--      R1-10) the command never deletes again: a dry run reports completed
--      true, zero rows and the stored files still pending; a real run with
--      pending files only hands them back for another try (retry true,
--      nothing in the database changes, no audit row); a real run with no
--      pending file is refused (55000 purge_done).
--      The append-only guard triggers of the 20 quotation, itinerary and
--      referral tables are disabled for the work of a first real run and
--      enabled again before the command returns (ALTER TABLE in this
--      transaction: other sessions wait; an error rolls everything back,
--      triggers included).
--   2. public.admin_purge_quotation_files_done(p_objects jsonb) returns jsonb
--        { done, pending }
--      p_objects: [{ bucket, path }], 1 to 1000 entries. Marks those saved
--      paths done after the server deleted them from Storage (or found them
--      already gone). Same Super Admin rule, for every company whose file is
--      marked. Paths not on the list, or already done, are ignored. Audit
--      admin.quotation_purge_files_removed with the number marked and the
--      number still pending (no path).
--   3. Two internal tables (row level security on, no table privilege for any
--      API role, read and written only by the two commands):
--        public.quotation_purge_runs  one row per first real run
--        public.quotation_purge_files the saved list of stored files to delete
--      Rows are never deleted; a file row changes only from pending to done.
--   4. The foreign key quotation_versions_evidence_fk (versions -> their
--      acceptance evidence; evidence also points back to its version) becomes
--      DEFERRABLE INITIALLY IMMEDIATE, so the command can defer it for the two
--      deletes of that cycle. Every other statement keeps the immediate check.
--
-- Stored files: Supabase refuses direct deletes from storage.objects, so the
-- command cannot remove the files. storageObjects lists every saved path still
-- pending (quotation-evidence and itinerary-sources for files not marked
-- removed, rendered-documents for every render of a removed itinerary); the
-- server action that calls the command deletes them through the Storage API
-- and then marks them done with admin_purge_quotation_files_done. If that step
-- is interrupted, the list stays in the database and the next real run hands
-- the pending paths back. files counts them.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input with hint confirm |
-- reason | objects; 55P03 purge_busy (another real run is working, or a table
-- stayed locked for 5 seconds); 55000 purge_done (a purge has run and no
-- stored file is pending).
-- Rollback (forward-only): a NEW migration revoking execute on both commands.
-- The deferrable foreign key behaves exactly as before for every statement
-- that does not defer it. The two tables are new and hold only file paths.
--
-- Apply history: written 3 December 2026 (linked bookings kept and listed: lead
-- decision the same day); edited in place on 4 December 2026 for review 1
-- findings R1-01 (only drafts lose the link; quotations of other bookings
-- kept), R1-03 (file list saved in the database before the delete, retry) and
-- R1-10 (no second destructive run), allowed because this file has run on no
-- kept database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. The evidence cycle may be checked at the end of the purge
-- ===========================================================================

alter table public.quotation_versions
  alter constraint quotation_versions_evidence_fk deferrable initially immediate;

-- ===========================================================================
-- 2. The purge record (internal)
-- ===========================================================================

create table public.quotation_purge_runs (
  id bigint generated always as identity primary key,
  run_by uuid not null references public.staff_profiles (user_id),
  run_at timestamptz not null default now()
);
create index quotation_purge_runs_run_by_idx on public.quotation_purge_runs (run_by);
comment on table public.quotation_purge_runs is
  'Declutter release step 9: one row per first real run of public.admin_purge_quotations. Once a row exists the command never deletes again. Internal: no table privilege; never changed or deleted.';

create table public.quotation_purge_files (
  id bigint generated always as identity primary key,
  run_id bigint not null references public.quotation_purge_runs (id),
  legal_entity_id uuid not null references public.legal_entities (id),
  bucket text not null check (bucket in ('quotation-evidence', 'itinerary-sources', 'rendered-documents')),
  object_path text not null check (char_length(object_path) between 1 and 1024),
  status text not null default 'pending' check (status in ('pending', 'done')),
  saved_at timestamptz not null default now(),
  done_at timestamptz,
  done_by uuid references public.staff_profiles (user_id),
  constraint quotation_purge_files_object_unique unique (bucket, object_path),
  constraint quotation_purge_files_done_complete check (
    (status = 'done') = (done_at is not null) and (done_at is null) = (done_by is null))
);
create index quotation_purge_files_pending_idx on public.quotation_purge_files (bucket, object_path) where status = 'pending';
create index quotation_purge_files_run_idx on public.quotation_purge_files (run_id);
create index quotation_purge_files_entity_idx on public.quotation_purge_files (legal_entity_id);
create index quotation_purge_files_done_by_idx on public.quotation_purge_files (done_by) where done_by is not null;
comment on table public.quotation_purge_files is
  'Declutter release step 9: every stored file the quotation purge removed rows for (bucket and path only, no content), saved in the same transaction as the deletes. pending until the server deleted it from Storage, then done. Internal: no table privilege; never deleted.';

-- A run row never changes; a file row only moves from pending to done, once; nothing is deleted.
create function authz.quotation_purge_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'quotation purge records are never deleted' using errcode = '42501';
  end if;
  if tg_table_name = 'quotation_purge_runs' then
    raise exception 'quotation purge runs never change' using errcode = '42501';
  end if;
  if old.status <> 'pending' or new.status <> 'done'
     or (to_jsonb(new) - array['status', 'done_at', 'done_by']) <> (to_jsonb(old) - array['status', 'done_at', 'done_by']) then
    raise exception 'quotation purge files only move from pending to done' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger quotation_purge_runs_a_guard before update or delete on public.quotation_purge_runs
  for each row execute function authz.quotation_purge_guard();
create trigger quotation_purge_files_a_guard before update or delete on public.quotation_purge_files
  for each row execute function authz.quotation_purge_guard();
revoke all on function authz.quotation_purge_guard() from public, anon, authenticated, service_role;

do $$
declare
  t text;
begin
  foreach t in array array['quotation_purge_runs', 'quotation_purge_files'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

-- ===========================================================================
-- 3. The command
-- ===========================================================================

create function public.admin_purge_quotations(p_confirm text, p_reason text, p_dry_run boolean default true)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  c_confirm constant text := 'DELETE QUOTATIONS AND ITINERARIES';
  -- One real run at a time (transaction advisory lock; a fixed key of this command).
  c_lock constant bigint := 2026121400060001;
  -- The append-only guards (20261120000200, 20261120000300, 20261120000500, 20261123000100).
  -- The booking guards stay on: only drafts are changed, and a draft may be edited.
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
    ['referral_draft_links', 'referral_draft_links_a_guard']];
  v_reason text := btrim(coalesce(p_reason, ''));
  v_dry boolean := coalesce(p_dry_run, true);
  v_completed boolean;
  v_run_id bigint;
  v_timeout text;
  i integer;
  v_kept_q uuid[];
  v_kept_r uuid[];
  v_docs uuid[];
  v_entities uuid[];
  v_quotations integer;
  v_versions integer;
  v_itineraries integer;
  v_referrals integer;
  v_files integer;
  v_links integer;
  v_bookings jsonb;
  v_cleared jsonb;
  v_pending jsonb;
  v_pending_n integer;
  v_kept jsonb;
  v_kept_bookings jsonb;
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

  -- A real run: one at a time. A second one at the same moment is told the CRM is busy.
  if not v_dry and not pg_catalog.pg_try_advisory_xact_lock(c_lock) then
    raise exception 'purge_busy' using errcode = '55P03';
  end if;
  v_completed := exists (select 1 from public.quotation_purge_runs);

  -- A first real run holds every quotation, itinerary and referral table before it counts:
  -- nothing is added or changed there while it works.
  if not v_dry and not v_completed then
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

  -- Kept (R1-01): quotations whose version is the source of a booking that is not a draft,
  -- the referral drafts they were made for, and the itineraries of those quotations.
  v_kept_q := array(
    select distinct qv.quotation_id from public.booking_versions b
    join public.quotation_versions qv on qv.id = b.source_quotation_version_id
    where b.status <> 'draft' order by 1);
  v_kept_r := array(
    select distinct q.referral_draft_id from public.quotations q
    where q.id = any (v_kept_q) and q.referral_draft_id is not null order by 1);
  select coalesce(jsonb_agg(jsonb_build_object('bookingVersionId', b.id, 'dealId', b.deal_id, 'dealReference', d.reference,
           'versionNo', b.version_no, 'status', b.status, 'quotationId', qv.quotation_id)
           order by d.reference, b.version_no, b.id), '[]'::jsonb)
  into v_kept_bookings
  from public.booking_versions b
  join public.deals d on d.id = b.deal_id
  join public.quotation_versions qv on qv.id = b.source_quotation_version_id
  where b.status <> 'draft';
  v_kept := jsonb_build_object(
    'quotations', cardinality(v_kept_q),
    'quotationVersions', (select count(*)::integer from public.quotation_versions v where v.quotation_id = any (v_kept_q)),
    'itineraries', (select count(*)::integer from public.itinerary_documents d where d.quotation_id = any (v_kept_q)),
    'referralDrafts', cardinality(v_kept_r),
    'files', (select count(*)::integer from public.quotation_evidence e where e.status <> 'removed' and e.quotation_id = any (v_kept_q))
           + (select count(*)::integer from public.itinerary_source_files f
              join public.itinerary_documents d on d.id = f.document_id
              where f.status <> 'removed' and d.quotation_id = any (v_kept_q))
           + (select count(*)::integer from public.itinerary_rendered_documents r
              join public.itinerary_documents d on d.id = r.document_id
              where d.quotation_id = any (v_kept_q)),
    'bookings', v_kept_bookings);

  -- ---------------------------------------------------------------------------
  -- After a purge (R1-10): never delete again; hand back the files still pending.
  -- ---------------------------------------------------------------------------
  if v_completed then
    v_entities := array(
      select e from (
        select f.legal_entity_id as e from public.quotation_purge_files f where f.status = 'pending'
        union select b.legal_entity_id from public.booking_versions b
              where b.status <> 'draft' and b.source_quotation_version_id is not null) x
      order by e);
    if exists (select 1 from unnest(v_entities) as e where not authz.holds_active_role('super_admin', e)) then
      raise exception 'not_authorized' using errcode = '42501';
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('bucket', f.bucket, 'path', f.object_path) order by f.bucket, f.object_path), '[]'::jsonb),
           count(*)::integer
    into v_pending, v_pending_n
    from public.quotation_purge_files f where f.status = 'pending';
    if not v_dry and v_pending_n = 0 then
      raise exception 'purge_done' using errcode = '55000';
    end if;
    return jsonb_build_object('dryRun', v_dry, 'completed', true, 'retry', not v_dry,
      'quotations', 0, 'quotationVersions', 0, 'itineraries', 0, 'referralDrafts', 0,
      'files', v_pending_n, 'bookingLinksCleared', 0, 'linkedBookings', '[]'::jsonb,
      'storageObjects', v_pending, 'kept', v_kept);
  end if;

  -- ---------------------------------------------------------------------------
  -- Before any purge: count and list what goes.
  -- ---------------------------------------------------------------------------
  v_docs := array(
    select d.id from public.itinerary_documents d
    where d.quotation_id is null or not (d.quotation_id = any (v_kept_q)) order by 1);

  -- Every company that owns a row to remove or a listed booking: the caller is a Super Admin of each.
  v_entities := array(
    select e from (
      select q.legal_entity_id as e from public.quotations q where not (q.id = any (v_kept_q))
      union select d.legal_entity_id from public.itinerary_documents d where d.id = any (v_docs)
      union select r.legal_entity_id from public.referral_drafts r where not (r.id = any (v_kept_r))
      union select b.legal_entity_id from public.booking_versions b where b.source_quotation_version_id is not null) x
    order by e);
  if exists (select 1 from unnest(v_entities) as e where not authz.holds_active_role('super_admin', e)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  select count(*)::integer into v_quotations from public.quotations q where not (q.id = any (v_kept_q));
  select count(*)::integer into v_versions from public.quotation_versions v where not (v.quotation_id = any (v_kept_q));
  v_itineraries := cardinality(v_docs);
  select count(*)::integer into v_referrals from public.referral_drafts r where not (r.id = any (v_kept_r));
  -- Booking drafts whose quotation link is cleared (and their old link values, for the audit row).
  select coalesce(jsonb_agg(jsonb_build_object('bookingVersionId', b.id, 'dealId', b.deal_id, 'dealReference', d.reference,
           'versionNo', b.version_no, 'status', b.status) order by d.reference, b.version_no, b.id), '[]'::jsonb),
         coalesce(jsonb_agg(jsonb_build_object('bookingVersionId', b.id, 'quotationVersionId', b.source_quotation_version_id,
           'quotationHash', b.source_quotation_hash, 'acceptedTier', b.source_accepted_tier) order by b.id), '[]'::jsonb),
         count(*)::integer
  into v_bookings, v_cleared, v_links
  from public.booking_versions b
  join public.deals d on d.id = b.deal_id
  where b.status = 'draft' and b.source_quotation_version_id is not null;
  -- The stored files of the rows that go.
  select coalesce(jsonb_agg(jsonb_build_object('bucket', o.bucket, 'path', o.path) order by o.bucket, o.path), '[]'::jsonb),
         count(*)::integer
  into v_pending, v_files
  from (select 'quotation-evidence' as bucket, e.object_path as path from public.quotation_evidence e
        where e.status <> 'removed' and not (e.quotation_id = any (v_kept_q))
        union all
        select 'itinerary-sources', f.object_path from public.itinerary_source_files f
        where f.status <> 'removed' and f.document_id = any (v_docs)
        union all
        select 'rendered-documents', r.object_path from public.itinerary_rendered_documents r
        where r.document_id = any (v_docs)) o;

  v_counts := jsonb_build_object(
    'quotations', v_quotations,
    'quotationVersions', v_versions,
    'itineraries', v_itineraries,
    'referralDrafts', v_referrals,
    'files', v_files,
    'bookingLinksCleared', v_links);

  if v_dry then
    return jsonb_build_object('dryRun', true, 'completed', false, 'retry', false) || v_counts
      || jsonb_build_object('linkedBookings', v_bookings, 'storageObjects', v_pending, 'kept', v_kept);
  end if;

  -- ---------------------------------------------------------------------------
  -- The first real run.
  -- ---------------------------------------------------------------------------
  insert into public.quotation_purge_runs (run_by) values ((select auth.uid())) returning id into v_run_id;

  -- 0. The list of stored files is saved before any row goes (R1-03).
  insert into public.quotation_purge_files (run_id, legal_entity_id, bucket, object_path)
  select v_run_id, o.legal_entity_id, o.bucket, o.path
  from (select e.legal_entity_id, 'quotation-evidence' as bucket, e.object_path as path from public.quotation_evidence e
        where e.status <> 'removed' and not (e.quotation_id = any (v_kept_q))
        union all
        select f.legal_entity_id, 'itinerary-sources', f.object_path from public.itinerary_source_files f
        where f.status <> 'removed' and f.document_id = any (v_docs)
        union all
        select r.legal_entity_id, 'rendered-documents', r.object_path from public.itinerary_rendered_documents r
        where r.document_id = any (v_docs)) o
  on conflict (bucket, object_path) do nothing;

  -- 1. Booking drafts lose the quotation link; every other booking version keeps it (R1-01).
  update public.booking_versions b
  set source_quotation_version_id = null, source_quotation_hash = null, source_accepted_tier = null
  where b.status = 'draft' and b.source_quotation_version_id is not null;

  -- 2. Conversions, then the rows that hang off a quotation version.
  delete from public.quotation_conversion_items ci using public.quotation_conversions c
  where ci.conversion_id = c.id and not (c.quotation_id = any (v_kept_q));
  delete from public.quotation_conversions c where not (c.quotation_id = any (v_kept_q));
  delete from public.quotation_version_lines x using public.quotation_versions v
  where x.quotation_version_id = v.id and not (v.quotation_id = any (v_kept_q));
  delete from public.quotation_version_tier_money x using public.quotation_versions v
  where x.quotation_version_id = v.id and not (v.quotation_id = any (v_kept_q));
  delete from public.quotation_version_instalments x using public.quotation_versions v
  where x.quotation_version_id = v.id and not (v.quotation_id = any (v_kept_q));
  delete from public.quotation_version_tiers x using public.quotation_versions v
  where x.quotation_version_id = v.id and not (v.quotation_id = any (v_kept_q));
  delete from public.quotation_version_items x using public.quotation_versions v
  where x.quotation_version_id = v.id and not (v.quotation_id = any (v_kept_q));
  delete from public.quotation_version_contacts x using public.quotation_versions v
  where x.quotation_version_id = v.id and not (v.quotation_id = any (v_kept_q));

  -- 3. Itineraries that go (fact drafts and difference runs point at each other: unlink first).
  delete from public.itinerary_fact_differences x
  using public.itinerary_difference_runs r, public.itinerary_fact_drafts f
  where x.run_id = r.id and r.draft_id = f.id and f.document_id = any (v_docs);
  update public.itinerary_fact_drafts f set status = 'draft', ready_run_id = null
  where f.ready_run_id is not null and f.document_id = any (v_docs);
  delete from public.itinerary_difference_runs r using public.itinerary_fact_drafts f
  where r.draft_id = f.id and f.document_id = any (v_docs);
  delete from public.itinerary_fact_drafts f where f.document_id = any (v_docs);
  delete from public.itinerary_rendered_documents r where r.document_id = any (v_docs);
  delete from public.itinerary_render_jobs j where j.document_id = any (v_docs);
  delete from public.itinerary_source_files s where s.document_id = any (v_docs);
  delete from public.itinerary_documents d where d.id = any (v_docs);

  -- 4. Quotations that go (accepted version and evidence point back: unlink, defer the evidence check).
  update public.quotations q set accepted_version_id = null
  where q.accepted_version_id is not null and not (q.id = any (v_kept_q));
  set constraints public.quotation_versions_evidence_fk deferred;
  delete from public.quotation_evidence e where not (e.quotation_id = any (v_kept_q));
  delete from public.quotation_versions v where not (v.quotation_id = any (v_kept_q));
  set constraints public.quotation_versions_evidence_fk immediate;
  delete from public.quotations q where not (q.id = any (v_kept_q));

  -- 5. Referral drafts that go.
  delete from public.referral_draft_links l where not (l.referral_draft_id = any (v_kept_r));
  delete from public.referral_drafts r where not (r.id = any (v_kept_r));

  for i in 1 .. array_length(c_guards, 1) loop
    execute format('alter table public.%I enable trigger %I', c_guards[i][1], c_guards[i][2]);
  end loop;

  -- One audit row: counts, kept counts, companies, the old link of every cleared draft. No path, no amount.
  perform authz.write_audit('admin.quotations_purged',
    case when cardinality(v_entities) = 1 then v_entities[1] end, null, 'quotation_purge', null, v_reason,
    v_counts || jsonb_build_object(
      'entityIds', to_jsonb(v_entities),
      'bookingVersionIds', coalesce((select jsonb_agg(x -> 'bookingVersionId') from jsonb_array_elements(v_cleared) x), '[]'::jsonb),
      'clearedLinks', v_cleared,
      'kept', v_kept - 'bookings',
      'keptBookingVersionIds', coalesce((select jsonb_agg(x -> 'bookingVersionId') from jsonb_array_elements(v_kept_bookings) x), '[]'::jsonb),
      'purgeRunId', v_run_id));

  select coalesce(jsonb_agg(jsonb_build_object('bucket', f.bucket, 'path', f.object_path) order by f.bucket, f.object_path), '[]'::jsonb),
         count(*)::integer
  into v_pending, v_pending_n
  from public.quotation_purge_files f where f.status = 'pending';

  return jsonb_build_object('dryRun', false, 'completed', true, 'retry', false) || v_counts
    || jsonb_build_object('files', v_pending_n, 'linkedBookings', v_bookings, 'storageObjects', v_pending, 'kept', v_kept);
end;
$$;
comment on function public.admin_purge_quotations(text, text, boolean) is
  'Declutter release step 9: removes every quotation, itinerary and referral draft except those linked to a booking that is not a draft (dry run by default); clears the quotation link on booking drafts only. Super Admin only, with the confirmation words and a reason; one audit row admin.quotations_purged. Saves the stored files to delete in quotation_purge_files and lists those still pending for the server to delete through the Storage API. Deletes once: later real runs only hand back pending files. Never run by a migration.';

-- ===========================================================================
-- 4. Stored files deleted: mark them done
-- ===========================================================================

create function public.admin_purge_quotation_files_done(p_objects jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_entities uuid[];
  v_done integer;
  v_pending integer;
begin
  if not authz.can_switch_live_settings(null) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_objects is null or jsonb_typeof(p_objects) <> 'array' or jsonb_array_length(p_objects) not between 1 and 1000 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'objects';
  end if;
  if exists (select 1 from jsonb_array_elements(p_objects) o
             where jsonb_typeof(o) <> 'object' or jsonb_typeof(o -> 'bucket') is distinct from 'string'
                or jsonb_typeof(o -> 'path') is distinct from 'string') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'objects';
  end if;
  -- A Super Admin of every company whose file is marked.
  v_entities := array(
    select distinct f.legal_entity_id from public.quotation_purge_files f
    join jsonb_array_elements(p_objects) o on f.bucket = o ->> 'bucket' and f.object_path = o ->> 'path'
    where f.status = 'pending' order by 1);
  if exists (select 1 from unnest(v_entities) as e where not authz.holds_active_role('super_admin', e)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  with x as (select distinct o ->> 'bucket' as bucket, o ->> 'path' as path from jsonb_array_elements(p_objects) o),
  d as (
    update public.quotation_purge_files f
    set status = 'done', done_at = now(), done_by = (select auth.uid())
    from x where f.bucket = x.bucket and f.object_path = x.path and f.status = 'pending'
    returning f.id)
  select count(*)::integer into v_done from d;
  select count(*)::integer into v_pending from public.quotation_purge_files f where f.status = 'pending';

  if v_done > 0 then
    perform authz.write_audit('admin.quotation_purge_files_removed',
      case when cardinality(v_entities) = 1 then v_entities[1] end, null, 'quotation_purge', null, null,
      jsonb_build_object('files', v_done, 'pending', v_pending, 'entityIds', to_jsonb(v_entities)));
  end if;
  return jsonb_build_object('done', v_done, 'pending', v_pending);
end;
$$;
comment on function public.admin_purge_quotation_files_done(jsonb) is
  'Declutter release step 9: after the server deleted the listed stored files of the quotation purge from Storage (or found them gone), marks those saved paths done. Super Admin only; audit admin.quotation_purge_files_removed with counts only.';

-- ===========================================================================
-- 5. Privileges
-- ===========================================================================

revoke all on function public.admin_purge_quotations(text, text, boolean) from public, anon, authenticated, service_role;
grant execute on function public.admin_purge_quotations(text, text, boolean) to authenticated;
revoke all on function public.admin_purge_quotation_files_done(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.admin_purge_quotation_files_done(jsonb) to authenticated;

commit;
