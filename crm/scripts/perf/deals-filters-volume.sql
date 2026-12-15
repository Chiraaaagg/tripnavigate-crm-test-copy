-- SYNTHETIC Deals work filters volume for speed measurements only
-- (redesign leftovers plan section 3.3; independent review P2-1).
-- Run after scripts/seed-local.mjs on a disposable LOCAL stack:
--   psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/perf/deals-filters-volume.sql
-- Optional smaller run (validation): PGOPTIONS='-c perf.scale=0.01'.
--
-- 10,000 Deals in the fixture Delhi branch, so the Delhi branch Manager sees
-- every one and Synthetic Sales Delhi A owns half of each kind. One quarter
-- per my_work_list kind (and the Home number it mirrors):
--   n % 4 = 0  needs_booking    imported-style Bitrix Deal at the trigger
--                               stage (category 0, UC_AD0SLH), no booking,
--                               one processed intake row each
--   n % 4 = 1  drafts           one bare package draft (also missing_details:
--                               a bare draft always has open issues)
--   n % 4 = 2  returned         confirmed package, Accounts review returned
--   n % 4 = 3  (none)           confirmed package, Accounts review approved
-- Every row has its own waiting time (minutes apart). Synthetic references
-- only (SYN-DWF-PERF-…, BX-6xxxxx on the synthetic portal). The notices switch
-- is off while seeding and restored at the end. The intake prompt switch is
-- NOT changed here: the speed test switches it on inside each rolled-back
-- run. Never run it on a hosted database: the guard below refuses anything
-- not labelled 'test' or missing the fixture markers of scripts/seed-local.mjs
-- (same guard as volume.sql and accounts-volume.sql).
do $$
begin
  if (select environment from public.deployment_settings limit 1) is distinct from 'test' then
    raise exception 'deals-filters-volume.sql runs only on a synthetic (test) database';
  end if;
  if not exists (select 1 from public.legal_entities where code = 'SYNTHETIC_B' and is_synthetic)
     or not exists (select 1 from public.integration_intake_config
                    where id = 'c0000000-0000-4000-8000-000000000001' and portal_domain = 'synthetic-portal.example.test')
     or (select count(*) from public.staff_profiles
         where (user_id, work_email) in (('a0000000-0000-4000-8000-000000000001'::uuid, 'sales.delhi.a@example.test'),
                                         ('a0000000-0000-4000-8000-000000000002'::uuid, 'sales.delhi.b@example.test'))) <> 2 then
    raise exception 'deals-filters-volume.sql runs only on a database seeded with the synthetic fixtures (scripts/seed-local.mjs)';
  end if;
  if exists (select 1 from public.deals where reference like 'SYN-DWF-PERF-%') then
    raise exception 'deals-filters-volume.sql already ran on this database (SYN-DWF-PERF- Deals exist); reset the local stack first';
  end if;
end $$;

begin;
set local lock_timeout = '15s';
select set_config('perf.scale', coalesce(nullif(current_setting('perf.scale', true), ''), '1'), true);
create function pg_temp.n(p integer) returns integer language sql immutable as
  $$ select greatest(4, (p * current_setting('perf.scale')::numeric)::integer) $$;

-- Notices off while seeding; restored at the end.
create temporary table perf_switch on commit drop as select notices_enabled from public.notice_settings where id;
update public.notice_settings set notices_enabled = false where id;

create temporary table perf_ctx on commit drop as
select e.id as entity_id, b.id as branch_id
from public.legal_entities e join public.branches b on b.legal_entity_id = e.id
where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL';

create temporary table perf_dwf on commit drop as
select g as n,
       case g % 4 when 0 then 'needs_booking' when 1 then 'drafts' when 2 then 'returned' else 'approved' end as kind,
       gen_random_uuid() as deal_id, gen_random_uuid() as version_id, gen_random_uuid() as inbox_id,
       -- Alternate owners inside each kind: Sales Delhi A (the measured Sales owner) and Sales Delhi B.
       case when (g / 4) % 2 = 0 then 'a0000000-0000-4000-8000-000000000001'::uuid
            else 'a0000000-0000-4000-8000-000000000002'::uuid end as owner_id,
       now() - interval '1 day' - (g || ' minutes')::interval as since,
       now() - interval '2 days' - (g || ' minutes')::interval as created_at
from generate_series(1, pg_temp.n(10000)) g;
analyze perf_dwf;

-- needs_booking: imported-style Deals at the trigger stage (provenance as volume.sql).
insert into public.integration_inbox (id, portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status, next_attempt_at, processed_at, origin, source_object)
select inbox_id, 'SYNTHETIC_MEMBER_0001', 'ONCRMDEALADD', 600000 + n, 1790000000 + n,
       encode(sha256(('dwf-perf-deal-' || n)::bytea), 'hex'), 'processed', null, now(), 'event', 'deal'
from perf_dwf where kind = 'needs_booking';

insert into public.deals (id, legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic,
  source_system, source_portal, source_deal_id, source_stage_id, source_category_id, source_created_at,
  source_modified_at, last_synced_at, last_verified_at, intake_inbox_id, source_assigned_by_id, created_at)
select deal_id, (select entity_id from perf_ctx), (select branch_id from perf_ctx),
       'BX-' || (600000 + n), 'Synthetic work filters perf deal ' || n, owner_id,
       false, 'bitrix', 'synthetic-portal.example.test', 600000 + n, 'UC_AD0SLH', 0,
       created_at, since, now(), now(), inbox_id, 1, created_at
from perf_dwf where kind = 'needs_booking';

update public.integration_inbox i set processed_deal_id = p.deal_id from perf_dwf p where i.id = p.inbox_id;

-- Every other kind: synthetic CRM Deals with one package version.
insert into public.deals (id, legal_entity_id, branch_id, reference, title, owner_user_id, created_at)
select deal_id, (select entity_id from perf_ctx), (select branch_id from perf_ctx),
       'SYN-DWF-PERF-' || lpad(n::text, 5, '0'), 'Synthetic work filters perf booking ' || n, owner_id, created_at
from perf_dwf where kind <> 'needs_booking';
analyze public.deals, public.integration_inbox;

insert into public.booking_versions (id, deal_id, legal_entity_id, branch_id, version_no, service_type, status, content_hash, created_by, created_at)
select version_id, deal_id, (select entity_id from perf_ctx), (select branch_id from perf_ctx), 1, 'package', 'draft',
       encode(sha256(('dwf-perf-v-' || n)::bytea), 'hex'), owner_id, created_at
from perf_dwf where kind <> 'needs_booking';
analyze public.booking_versions;

-- drafts: the waiting time is the last save.
update public.booking_versions v set updated_at = p.since from perf_dwf p where v.id = p.version_id and p.kind = 'drafts';

-- returned and approved: confirmed (as accounts-volume.sql), then the Accounts review.
update public.booking_versions v set status = 'confirmed', confirmed_at = p.created_at + interval '1 hour', confirmed_by = p.owner_id
from perf_dwf p where v.id = p.version_id and p.kind in ('returned', 'approved');
insert into public.accounts_booking_reviews (booking_version_id, deal_id, legal_entity_id, status, return_reason, reviewed_by, reviewed_at)
select version_id, deal_id, (select entity_id from perf_ctx), case kind when 'returned' then 'returned' else 'approved' end,
       case kind when 'returned' then 'Synthetic perf return reason ' || n end,
       'a0000000-0000-4000-8000-000000000006', since
from perf_dwf where kind in ('returned', 'approved');

update public.notice_settings s set notices_enabled = p.notices_enabled from perf_switch p where s.id;
commit;
analyze public.deals, public.booking_versions, public.accounts_booking_reviews, public.integration_inbox;
