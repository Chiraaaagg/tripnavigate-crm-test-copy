-- TripNavigate CRM - Batch 1 release 2 (B1R2), file 1 of 6: images of the accepted
-- passengers while a draft that follows a confirmed booking version is open.
--
-- Contract: batch 1 release 2 (contract-release2.md), sections 1, 1.1 to 1.3, 2.2 and 2.3.
--
-- New:
--   authz.booking_draft_passenger_images: one row per passenger that the open draft
--     touched (the passenger row and the passport row as they were before the draft's
--     first write to them) or added (a mark without values). Emptied when the draft is
--     submitted, applied or given up. Row security on, no policy, no grant.
--   authz.booking_draft_passenger_images_guard(): the rows are written only under the
--     transaction flag authz.passenger_draft.
--   authz.draft_passenger_image_take(booking_versions, integer): takes one image.
--   public.traveller_id_proofs.draft_version_id: the revising draft in which an ID file
--     was attached; null for every other file, all existing rows included.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R2 (20261228000100)"):
--   authz.traveller_id_proofs_detach(): body copied from
--     20261120000100_b12_traveller_id_proof.sql:217-242. Under the flag, a passenger
--     with a touched image keeps the accepted files; the files attached in the draft go.
--   authz.deal_traveller_seq_high(uuid): body copied from
--     20261202000200_visa_booking_form.sql:362-372. Counts the image rows too.
--
-- The first statement stops this file while a draft that follows a confirmed version is
-- open. No refusal token and no hint is added for the app.
-- The guard reads once. A draft opened after it is covered by the later files of this release:
-- apply all six in one go.
--
-- Rollback (forward-only): a NEW migration restoring the two bodies from the lines
-- above, once no image row and no open draft file exists. The table and the column stay.
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- B1R2 (20261228000100): this release starts with no draft that follows a confirmed version.
do $$
begin
  if exists (select 1 from public.booking_versions v
             where v.status = 'draft' and v.revises_version_id is not null) then
    raise exception 'a draft that follows a confirmed booking version is open: settle it first'
      using errcode = '55000';
  end if;
end;
$$;

-- ===========================================================================
-- 1. Images of the accepted passengers (contract 1.1)
-- ===========================================================================

create table authz.booking_draft_passenger_images (
  booking_version_id uuid not null,
  deal_id uuid not null,
  legal_entity_id uuid not null,
  seq integer not null check (seq between 1 and 100),
  kind text not null check (kind in ('touched', 'added')),
  traveller_id uuid not null,
  name_changed boolean not null default false,
  passenger jsonb check (passenger is null or jsonb_typeof(passenger) = 'object'),
  passport jsonb check (passport is null or jsonb_typeof(passport) = 'object'),
  created_by uuid not null references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (booking_version_id, seq),
  constraint booking_draft_passenger_images_deal_seq_key unique (deal_id, seq),
  foreign key (legal_entity_id, deal_id, booking_version_id)
    references public.booking_versions (legal_entity_id, deal_id, id),
  constraint booking_draft_passenger_images_touched_check check ((kind = 'touched') = (passenger is not null)),
  constraint booking_draft_passenger_images_added_check check (kind = 'touched' or (passport is null and not name_changed))
);
create index booking_draft_passenger_images_traveller_idx on authz.booking_draft_passenger_images (traveller_id);
create index booking_draft_passenger_images_created_by_idx on authz.booking_draft_passenger_images (created_by);
alter table authz.booking_draft_passenger_images enable row level security;
revoke all on authz.booking_draft_passenger_images from public, anon, authenticated, service_role;
comment on table authz.booking_draft_passenger_images is
  'Restricted passenger and passport data (B1R2): the accepted row of each passenger that the open draft of a confirmed booking touched, and a mark for each passenger it added. Definer functions only; no policy, no grant. Emptied when the draft is submitted, applied or given up.';

-- Written only by the passenger commands, which set the flag for their own transaction.
create function authz.booking_draft_passenger_images_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('authz.passenger_draft', true), '') <> 'on:' || txid_current()::text then
    raise exception 'passenger images are written by the passenger commands only' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if tg_op = 'UPDATE' and (new.booking_version_id is distinct from old.booking_version_id
     or new.deal_id is distinct from old.deal_id or new.legal_entity_id is distinct from old.legal_entity_id
     or new.seq is distinct from old.seq or new.kind is distinct from old.kind
     or new.traveller_id is distinct from old.traveller_id or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at) then
    raise exception 'passenger images are written by the passenger commands only' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function authz.booking_draft_passenger_images_guard() from public, anon, authenticated, service_role;
create trigger booking_draft_passenger_images_a_guard
  before insert or update or delete on authz.booking_draft_passenger_images
  for each row execute function authz.booking_draft_passenger_images_guard();

-- ===========================================================================
-- 2. The draft an ID file was attached in (contract 1.2)
-- ===========================================================================

alter table public.traveller_id_proofs
  add column draft_version_id uuid,
  add constraint traveller_id_proofs_draft_version_fkey
    foreign key (legal_entity_id, deal_id, draft_version_id)
    references public.booking_versions (legal_entity_id, deal_id, id);
create index traveller_id_proofs_draft_version_idx on public.traveller_id_proofs (draft_version_id)
  where draft_version_id is not null;
comment on column public.traveller_id_proofs.draft_version_id is
  'B1R2: the open draft of a confirmed booking in which the file was attached. Null for every other file and once that draft is submitted or applied. A removed file keeps its value.';

-- ===========================================================================
-- 3. Take one image (contract 1.3)
-- ===========================================================================

-- True when an image was taken: the version is a draft that follows a confirmed one, the
-- number has no image yet and a passenger stands at it. The caller holds the draft's row
-- lock. A caller that already set the flag keeps it; otherwise it is cleared again here.
create function authz.draft_passenger_image_take(p_version public.booking_versions, p_seq integer) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_trav public.deal_travellers%rowtype;
  v_passport jsonb;
  v_flag text;
begin
  if p_version.id is null or p_version.status <> 'draft' or p_version.revises_version_id is null then
    return false;
  end if;
  if exists (select 1 from authz.booking_draft_passenger_images m
             where m.booking_version_id = p_version.id and m.seq = p_seq) then
    return false;
  end if;
  select * into v_trav from public.deal_travellers t where t.deal_id = p_version.deal_id and t.seq = p_seq;
  if not found then
    return false;
  end if;
  select to_jsonb(x) into v_passport from public.traveller_identities x where x.traveller_id = v_trav.id;
  v_flag := coalesce(current_setting('authz.passenger_draft', true), '');
  perform set_config('authz.passenger_draft', 'on:' || txid_current()::text, true);
  insert into authz.booking_draft_passenger_images (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id,
    name_changed, passenger, passport, created_by)
  values (p_version.id, p_version.deal_id, p_version.legal_entity_id, p_seq, 'touched', v_trav.id,
    false, to_jsonb(v_trav), v_passport, (select auth.uid()));
  perform set_config('authz.passenger_draft', v_flag, true);
  -- The number only; no name and no value.
  perform authz.write_audit('booking.passenger_image_taken', p_version.legal_entity_id, p_version.branch_id,
    'booking_version', p_version.id, null,
    jsonb_build_object('dealId', p_version.deal_id, 'versionNo', p_version.version_no, 'seq', p_seq,
      'hasPassport', v_passport is not null));
  return true;
end;
$$;
revoke all on function authz.draft_passenger_image_take(public.booking_versions, integer) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. ID files of a renamed or removed passenger (contract 2.2)
-- ===========================================================================

-- Replaces 20261120000100_b12_traveller_id_proof.sql:217 (latest body; changed lines marked).
create or replace function authz.traveller_id_proofs_detach() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_reason text;
  v_file record;
  v_keep_accepted boolean;  -- B1R2 (20261228000100)
begin
  if tg_op = 'DELETE' then
    v_reason := 'traveller_removed';
  elsif authz.traveller_name_key(new.full_name) is distinct from authz.traveller_name_key(old.full_name) then
    v_reason := 'traveller_changed';
  else
    return null;
  end if;
  -- B1R2 (20261228000100): inside a passenger command of a draft that revises a version, the
  -- accepted files of an accepted passenger stay with the accepted booking. Files attached in
  -- the draft go with the name they were attached for.
  v_keep_accepted := coalesce(current_setting('authz.passenger_draft', true), '') = 'on:' || txid_current()::text
    and exists (select 1 from authz.booking_draft_passenger_images m
                where m.traveller_id = old.id and m.kind = 'touched');
  for v_file in
    update public.traveller_id_proofs f
    set status = 'removed', removed_reason = v_reason, removed_at = now(), removed_by = (select auth.uid())
    where f.traveller_id = old.id and f.status <> 'removed'
      and (not v_keep_accepted or f.draft_version_id is not null)  -- B1R2 (20261228000100)
    returning f.id, f.deal_id, f.legal_entity_id
  loop
    perform authz.write_audit('booking.id_proof_detached', v_file.legal_entity_id,
      (select d.branch_id from public.deals d where d.id = v_file.deal_id), 'traveller_id_proof', v_file.id, null,
      jsonb_build_object('dealId', v_file.deal_id, 'fileId', v_file.id, 'reason', v_reason));
  end loop;
  return null;
end;
$$;

-- ===========================================================================
-- 5. Highest passenger number (contract 2.3)
-- ===========================================================================

-- Replaces 20261202000200_visa_booking_form.sql:362 (latest body; changed lines marked).
create or replace function authz.deal_traveller_seq_high(p_deal uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select greatest(
    coalesce((select max(t.seq) from public.deal_travellers t where t.deal_id = p_deal), 0),
    coalesce((select max(s.seq) from public.booking_version_travellers s
              join public.booking_versions v on v.id = s.booking_version_id
              where v.deal_id = p_deal), 0),
    coalesce((select max(a.traveller_seq) from public.visa_applications a where a.deal_id = p_deal), 0),
    coalesce((select max(f.traveller_seq) from public.deal_traveller_fills f where f.deal_id = p_deal), 0),
    -- B1R2 (20261228000100): numbers held by an open draft's images.
    coalesce((select max(m.seq) from authz.booking_draft_passenger_images m where m.deal_id = p_deal), 0),
    coalesce((select max(r.traveller_seq) from public.flight_ticket_revisions r where r.deal_id = p_deal), 0))
$$;

commit;
