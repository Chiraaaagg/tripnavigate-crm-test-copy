-- TripNavigate CRM - issues batch 2 (Purchase, PU2), item 21: pre-tour checks, schema.
--
-- Plan: Tripnavigate-docs implementation/crm-issues-2026-12-12/plan.md
-- (Batch 2), contract-batch2-purchase.md section 3.5. Owner approved the plan
-- with all recommended answers on 16 December 2026 (no timer, no reminder;
-- the check is done by the task holder).
--
-- What changes (additive only; nothing existing is altered):
--   1. public.task_pretour_checks: one row per supplier-confirmed Purchase
--      task and kind, written by the commands of 20261217000210:
--        hotel_reconfirm  the hotel was called 3 days before check-in and the
--                         booking still stands (who confirmed, optional note);
--        driver_details   the transfer's driver name, mobile and vehicle
--                         number (optional note).
--      The row keeps the service start date it was done for
--      (service_start_on), so a check done before the date moved reads as
--      due again for the new date. Request id unique per company (safe
--      retries), row version for optimistic saves.
--   2. Shape checks on every text column; the hotel kind carries only
--      confirmed_with, the driver kind only the three driver fields.
--   3. Guards: no row is ever deleted; id, company, branch, Deal, task and
--      kind never change (a check is done again when the travel date moves,
--      and driver details may be corrected).
--   4. Row level security on, the restrictive valid-session policy, no table
--      privilege for anyone. Driver name and mobile are personal data: read
--      only through public.purchase_pretour_get and public.deal_pretour_checks
--      (20261217000220); never in audit details, lists, Home counts or
--      History.
--   5. Indexes on the Deal and done_by foreign keys; unique (task_id, kind)
--      covers the task reads.
--
-- Bodies replaced: none. Refusal tokens: none (schema only; the guards raise
-- 42501 with a plain message, never reached by the app).
--
-- No switch: nothing writes this table until a Purchase task is
-- supplier-confirmed and its holder presses the button.
--
-- Rollback (forward-only): leave the table (empty or unread under the old
-- app); a NEW migration revoking execute on the commands of 20261217000210.
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Table
-- ===========================================================================

create table public.task_pretour_checks (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null references public.legal_entities (id),
  branch_id uuid not null,
  deal_id uuid not null,
  task_id uuid not null,
  kind text not null check (kind in ('hotel_reconfirm', 'driver_details')),
  -- The service start date (hotel check-in, transfer date) this check was done for.
  service_start_on date not null,
  confirmed_with text,
  driver_name text,
  driver_mobile text,
  vehicle_number text,
  note text,
  done_by uuid not null references public.staff_profiles (user_id),
  done_at timestamptz not null default now(),
  request_id uuid not null,
  row_version integer not null default 1 check (row_version >= 1),
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, task_id) references public.fulfilment_tasks (legal_entity_id, id),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id),
  unique (task_id, kind),
  unique (legal_entity_id, request_id),
  -- 2. Text shape, each when not null.
  constraint task_pretour_checks_confirmed_with_shape check (confirmed_with is null
    or (char_length(confirmed_with) between 2 and 120 and confirmed_with = btrim(confirmed_with)
        and confirmed_with !~ E'[\\x01-\\x1f\\x7f]')),
  constraint task_pretour_checks_driver_name_shape check (driver_name is null
    or (char_length(driver_name) between 2 and 120 and driver_name = btrim(driver_name)
        and driver_name !~ E'[\\x01-\\x1f\\x7f]')),
  constraint task_pretour_checks_driver_mobile_shape check (driver_mobile is null or driver_mobile ~ '^[0-9+() -]{6,20}$'),
  constraint task_pretour_checks_vehicle_number_shape check (vehicle_number is null
    or vehicle_number ~ '^[A-Z0-9][A-Z0-9 -]{2,18}[A-Z0-9]$'),
  -- Line breaks (LF, CR) are allowed in a note; no other control character.
  constraint task_pretour_checks_note_shape check (note is null
    or (char_length(note) between 1 and 300 and note !~ E'[\\x01-\\x09\\x0b\\x0c\\x0e-\\x1f\\x7f]')),
  constraint task_pretour_checks_hotel_shape check (kind <> 'hotel_reconfirm'
    or (confirmed_with is not null and driver_name is null and driver_mobile is null and vehicle_number is null)),
  constraint task_pretour_checks_driver_shape check (kind <> 'driver_details'
    or (driver_name is not null and driver_mobile is not null and vehicle_number is not null and confirmed_with is null))
);
create index task_pretour_checks_deal_idx on public.task_pretour_checks (legal_entity_id, branch_id, deal_id);
create index task_pretour_checks_done_by_idx on public.task_pretour_checks (done_by);

comment on table public.task_pretour_checks is
  'PU2: pre-tour checks on supplier-confirmed Purchase tasks (hotel reconfirmation, transfer driver details). One row per task and kind. Driver name and mobile are personal data: read only through purchase_pretour_get and deal_pretour_checks. No table grant.';
comment on column public.task_pretour_checks.service_start_on is
  'PU2: the service start date (hotel check-in, transfer date) the check was done for. A check whose date differs from the current booking date reads as due again.';

-- ===========================================================================
-- 3. Guards
-- ===========================================================================

create function authz.pretour_no_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  raise exception '% rows cannot be deleted', tg_table_name using errcode = '42501';
end;
$$;

-- The identity of a check never changes; every other column may (done again for a new date, details corrected).
create function authz.pretour_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.id is distinct from old.id or new.legal_entity_id is distinct from old.legal_entity_id
     or new.branch_id is distinct from old.branch_id or new.deal_id is distinct from old.deal_id
     or new.task_id is distinct from old.task_id or new.kind is distinct from old.kind then
    raise exception 'pre-tour check identity is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger task_pretour_checks_a_no_delete before delete on public.task_pretour_checks
  for each row execute function authz.pretour_no_delete();
create trigger task_pretour_checks_b_guard before update on public.task_pretour_checks
  for each row execute function authz.pretour_guard();

revoke all on function authz.pretour_no_delete(), authz.pretour_guard() from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. Row level security: no permissive policy, no table privilege.
-- ===========================================================================

alter table public.task_pretour_checks enable row level security;
create policy require_valid_session on public.task_pretour_checks as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.task_pretour_checks from public, anon, authenticated, service_role;

commit;
