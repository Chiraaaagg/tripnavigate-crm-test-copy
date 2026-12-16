-- TripNavigate CRM - issues batch 5 (QU5): Google review mark on a Deal.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch5-queues.md
-- section 3.5 (item 22; owner answer 12, 16 December 2026).
--
-- What changes: a new table and four functions, in the pattern of
-- public.deal_message_prefs (20261205000110_customer_message_schema.sql:108-126,
-- RLS loop :731-741; command 20261206000200_conflict_code_all.sql:3091).
--   public.deal_google_reviews        one row per Deal, created at the first
--                                     mark; never deleted (guard); RLS on with
--                                     the restrictive session policy and no
--                                     permissive policy; no table grants.
--   authz.deal_review_can_mark(deal)  the Deal's Sales person (owner holding
--                                     an active Sales role) or the branch Manager.
--   authz.deal_review_can_read(deal)  can mark, or Accounts of the company.
--                                     Purchase-only, Flight-only, Visa-only users
--                                     and other Sales people: false.
--   public.deal_google_review_get(deal)            read for the Deal Overview;
--                                     null when the caller may not read it or
--                                     the Deal has no confirmed booking.
--   public.deal_google_review_mark(deal, expected_row_version, received_on,
--                                  review_url, request_id)
--   public.deal_google_review_undo(deal, expected_row_version, request_id)
--     Each command authorizes first, then validates, locks the row, replays a
--     repeated request id without a second audit row, and writes its audit
--     row in the same transaction (deals.google_review_marked with dealId,
--     receivedOn, hasLink - never the link; deals.google_review_undone with
--     dealId).
-- Nothing is written to Bitrix. public.deals is not altered. No trigger,
-- outbox event or notice is added. No switch.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input (hint requestId,
-- receivedOn, reviewUrl); PT409 version_changed; 55000 wrong_state (hint
-- booking_not_confirmed, already_received, not_received; the guard on delete
-- or a key change); P0002 not_found (undo with no row).
-- Rollback (forward-only): a NEW migration revoking execute on the three
-- public functions. The table and its rows stay.
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Table
-- ===========================================================================

create table public.deal_google_reviews (
  deal_id uuid primary key,
  legal_entity_id uuid not null,
  branch_id uuid not null,
  status text not null check (status in ('received', 'not_received')),
  received_on date check (received_on is null or received_on >= date '2020-01-01'),
  review_url text check (review_url is null or (length(review_url) between 12 and 500 and review_url ~ '^https://[^[:space:]]+$')),
  marked_by uuid references public.staff_profiles (user_id),
  marked_at timestamptz,
  undone_by uuid references public.staff_profiles (user_id),
  undone_at timestamptz,
  last_request_id uuid,
  row_version integer not null default 1 check (row_version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id),
  check ((status = 'received') = (received_on is not null)),
  check (status <> 'received' or (marked_by is not null and marked_at is not null)),
  check (status = 'received' or review_url is null)
);
create index deal_google_reviews_deal_fk_idx on public.deal_google_reviews (legal_entity_id, branch_id, deal_id);
create index deal_google_reviews_marked_by_idx on public.deal_google_reviews (marked_by) where marked_by is not null;
create index deal_google_reviews_undone_by_idx on public.deal_google_reviews (undone_by) where undone_by is not null;
comment on table public.deal_google_reviews is
  'QU5: the Google review mark of a Deal (one row per Deal, created at the first mark). Written only by deal_google_review_mark and deal_google_review_undo.';

-- Never deleted; the Deal, company and creation time of a row never change.
create function authz.deal_google_reviews_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'no_delete';
  end if;
  if new.deal_id is distinct from old.deal_id or new.legal_entity_id is distinct from old.legal_entity_id
     or new.created_at is distinct from old.created_at then
    raise exception 'wrong_state' using errcode = '55000', hint = 'key_change';
  end if;
  return new;
end;
$$;

create trigger deal_google_reviews_a_guard before update or delete on public.deal_google_reviews
  for each row execute function authz.deal_google_reviews_guard();

alter table public.deal_google_reviews enable row level security;
create policy require_valid_session on public.deal_google_reviews as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.deal_google_reviews from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Who may mark and read
-- ===========================================================================

create function authz.deal_review_can_mark(p_deal uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false)
    and exists (
      select 1 from public.deals d
      where d.id = p_deal and d.removed_at is null
        and ((d.owner_user_id = (select auth.uid()) and authz.holds_active_role('sales', d.legal_entity_id))
             or authz.is_branch_sales_manager(d.id)))
$$;

create function authz.deal_review_can_read(p_deal uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select authz.deal_review_can_mark(p_deal)
    or exists (
      select 1 from public.deals d
      where d.id = p_deal and d.removed_at is null and coalesce(authz.can_accounts(d.legal_entity_id), false))
$$;

create function authz.deal_has_confirmed_booking(p_deal uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.booking_versions v where v.deal_id = p_deal and v.status = 'confirmed')
$$;

-- ===========================================================================
-- 3. Read
-- ===========================================================================

create function public.deal_google_review_get(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_row public.deal_google_reviews%rowtype;
begin
  if p_deal_id is null or not authz.deal_review_can_read(p_deal_id) or not authz.deal_has_confirmed_booking(p_deal_id) then
    return null;
  end if;
  select * into v_row from public.deal_google_reviews r where r.deal_id = p_deal_id;
  return jsonb_build_object(
    'dealId', p_deal_id,
    'status', coalesce(v_row.status, 'not_received'),
    'receivedOn', v_row.received_on,
    'reviewUrl', case when v_row.status = 'received' then v_row.review_url end,
    'markedByName', case when v_row.status = 'received'
                         then (select p.display_name from public.staff_profiles p where p.user_id = v_row.marked_by) end,
    'markedAt', case when v_row.status = 'received' then v_row.marked_at end,
    'canMark', authz.deal_review_can_mark(p_deal_id),
    'rowVersion', coalesce(v_row.row_version, 0));
end;
$$;
comment on function public.deal_google_review_get(uuid) is
  'QU5: the Google review line of the Deal Overview; null when the caller may not read it or the Deal has no confirmed booking.';

-- ===========================================================================
-- 4. Commands
-- ===========================================================================

create function public.deal_google_review_mark(p_deal_id uuid, p_expected_row_version integer, p_received_on date,
  p_review_url text, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_row public.deal_google_reviews%rowtype;
  v_created boolean := false;
  v_url text;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  if not coalesce(authz.deal_review_can_mark(p_deal_id), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if not authz.deal_has_confirmed_booking(v_deal.id) then
    raise exception 'wrong_state' using errcode = '55000', hint = 'booking_not_confirmed';
  end if;
  if p_received_on is null or p_received_on < date '2020-01-01' or p_received_on > v_today then
    raise exception 'invalid_input' using errcode = '22023', hint = 'receivedOn';
  end if;
  v_url := nullif(btrim(coalesce(p_review_url, '')), '');
  if v_url is not null and not (length(v_url) between 12 and 500 and v_url ~ '^https://[^[:space:]]+$') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reviewUrl';
  end if;

  insert into public.deal_google_reviews (deal_id, legal_entity_id, branch_id, status)
  values (v_deal.id, v_deal.legal_entity_id, v_deal.branch_id, 'not_received')
  on conflict (deal_id) do nothing;
  v_created := found;
  select * into v_row from public.deal_google_reviews r where r.deal_id = v_deal.id for update;
  if not v_created then
    if v_row.last_request_id = p_request_id then
      return jsonb_build_object('outcome', 'existing', 'dealId', v_deal.id, 'status', v_row.status, 'rowVersion', v_row.row_version);
    end if;
    if p_expected_row_version is distinct from v_row.row_version then
      raise exception 'version_changed' using errcode = 'PT409';
    end if;
  elsif coalesce(p_expected_row_version, 0) <> 0 then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if v_row.status = 'received' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'already_received';
  end if;

  update public.deal_google_reviews r
  set status = 'received', received_on = p_received_on, review_url = v_url,
      marked_by = (select auth.uid()), marked_at = now(), last_request_id = p_request_id,
      row_version = case when v_created then r.row_version else r.row_version + 1 end,
      updated_at = now()
  where r.deal_id = v_deal.id
  returning * into v_row;

  perform authz.write_audit('deals.google_review_marked', v_deal.legal_entity_id, v_deal.branch_id, 'deal', v_deal.id, null,
    jsonb_build_object('dealId', v_deal.id, 'receivedOn', p_received_on, 'hasLink', v_url is not null));

  return jsonb_build_object('outcome', case when v_created then 'created' else 'updated' end, 'dealId', v_deal.id,
    'status', 'received', 'rowVersion', v_row.row_version);
end;
$$;
comment on function public.deal_google_review_mark(uuid, integer, date, text, uuid) is
  'QU5: the Deal''s Sales person or branch Manager marks the Google review as received (date, optional https link). Audited without the link.';

create function public.deal_google_review_undo(p_deal_id uuid, p_expected_row_version integer, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_row public.deal_google_reviews%rowtype;
begin
  if not coalesce(authz.deal_review_can_mark(p_deal_id), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  select * into v_row from public.deal_google_reviews r where r.deal_id = v_deal.id for update;
  if v_row.deal_id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_row.last_request_id = p_request_id then
    return jsonb_build_object('outcome', 'existing', 'dealId', v_deal.id, 'status', v_row.status, 'rowVersion', v_row.row_version);
  end if;
  if p_expected_row_version is distinct from v_row.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if v_row.status <> 'received' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'not_received';
  end if;

  -- marked_by and marked_at stay as history.
  update public.deal_google_reviews r
  set status = 'not_received', received_on = null, review_url = null,
      undone_by = (select auth.uid()), undone_at = now(), last_request_id = p_request_id,
      row_version = r.row_version + 1, updated_at = now()
  where r.deal_id = v_deal.id
  returning * into v_row;

  perform authz.write_audit('deals.google_review_undone', v_deal.legal_entity_id, v_deal.branch_id, 'deal', v_deal.id, null,
    jsonb_build_object('dealId', v_deal.id));

  return jsonb_build_object('outcome', 'updated', 'dealId', v_deal.id, 'status', 'not_received', 'rowVersion', v_row.row_version);
end;
$$;
comment on function public.deal_google_review_undo(uuid, integer, uuid) is
  'QU5: the Deal''s Sales person or branch Manager removes the Google review mark (date and link cleared; who marked it stays). Audited.';

-- ===========================================================================
-- 5. Privileges
-- ===========================================================================

revoke all on function
  authz.deal_google_reviews_guard(), authz.deal_review_can_mark(uuid), authz.deal_review_can_read(uuid),
  authz.deal_has_confirmed_booking(uuid),
  public.deal_google_review_get(uuid),
  public.deal_google_review_mark(uuid, integer, date, text, uuid),
  public.deal_google_review_undo(uuid, integer, uuid)
from public, anon, authenticated, service_role;
grant execute on function
  public.deal_google_review_get(uuid),
  public.deal_google_review_mark(uuid, integer, date, text, uuid),
  public.deal_google_review_undo(uuid, integer, uuid)
to authenticated;

commit;
