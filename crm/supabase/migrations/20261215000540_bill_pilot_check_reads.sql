-- TripNavigate CRM - billing (release 2), S4 agent D: "Pilot check" read and
-- its CSV export.
--
-- Plan: implementation/billing-2026-11-19/build-plan.md section 3.4 (Pilot
-- matching view) and section 5 (success measures); prototype
-- 72-billing.js pilotPage (CSV columns: CRM bill number, Deal, For, CRM total,
-- Official number(s), Official total, Result, Reason or note);
-- implementation/declutter-build-2026-12-03/bl-brief.md.
--
-- What changes:
--
--   Index customer_documents_branch_released_idx (branch, issue date of
--   released Invoices and Credit Notes).
--
--   authz.bill_pilot_branch_ids(p_entity uuid) returns uuid[]
--     The pilot branches of a company: accounts_settings.bill_pilot_branch_ids
--     (lead's migration). Read through to_jsonb so this file does not depend
--     on the column's order of creation; empty when the column or row is
--     missing. Used only to say whether a branch is a pilot branch; the
--     check itself runs for any branch the caller may read.
--
--   public.bill_pilot_check(p_branch_id uuid, p_month text) returns jsonb
--     p_month 'YYYY-MM' (2000-01 to the current month in India).
--     { branchId, branchName, month, isPilotBranch, viewer, canEdit,
--       counts: { total, matched, totalDiffers, notPaired, groupedDifferently,
--                 noOfficial, totalNotTyped },
--       pairedPercent   (paired or marked, of all bills),
--       matchedPercent  (matched, of one-to-one bills with both totals),
--       oneToOnePercent (one-to-one, of bills linked to an official invoice),
--       rows[]: { documentId, dealId, dealReference, kind, number, svcCode,
--                 forText, totalPaise, issueDate, result, officialRefs[],
--                 officialTotalPaise, differencePaise, reason, daysWaiting },
--       truncated (more than 2000 bills: rows cut, counts complete),
--       extras[]: the month's "Official invoices without a CRM bill" }
--     Rows: released Invoices and Credit Notes of the branch issued in the
--     month (advance invoices excluded). Percentages are text with one
--     decimal, null when the base is 0.
--     Who: Accounts of the branch's company or the branch Manager (authz.
--     acct_a_entities / acct_m_branches), never a holder of Purchase, Flight
--     or Visa in that company; Deals of the caller's environment only
--     (synthetic in test). Null for anyone else.
--
--   public.bill_pilot_check_export(p_branch_id uuid, p_month text) returns jsonb
--     The same JSON, for the CSV download; writes the audit row
--     accounts.bill_pilot.exported (branch, month, row count) in the same
--     transaction. 42501 for anyone who may not read the check.
--
-- Rollback (forward-only): a NEW migration revoking execute on both reads.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- The month's released bills of one branch (the check reads them by branch and issue date).
create index customer_documents_branch_released_idx on public.customer_documents (branch_id, issue_date)
  where status = 'released' and kind in ('invoice', 'credit_note');

create function authz.bill_pilot_branch_ids(p_entity uuid) returns uuid[]
language plpgsql stable security definer set search_path = '' as $$
declare
  v jsonb;
  v_ids uuid[];
begin
  select to_jsonb(s) -> 'bill_pilot_branch_ids' into v from public.accounts_settings s where s.legal_entity_id = p_entity;
  if v is null or jsonb_typeof(v) <> 'array' then
    return array[]::uuid[];
  end if;
  begin
    select coalesce(array_agg(e::uuid), array[]::uuid[]) into v_ids from jsonb_array_elements_text(v) e;
  exception when others then
    return array[]::uuid[];
  end;
  return v_ids;
end;
$$;

-- The check itself; the caller's access is decided by the public wrappers.
create function authz.bill_pilot_check_core(p_branch public.branches, p_month date, p_syn boolean, p_viewer text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c_cap constant integer := 2000;
  v_rows jsonb;
  v_counts jsonb;
  v_total integer;
  v_matched integer;
  v_differs integer;
  v_not_paired integer;
  v_grouped integer;
  v_none integer;
  v_not_typed integer;
  v_extras jsonb;
  v_pct text;
  v_match_pct text;
  v_one_pct text;
begin
  with base as (
    select row_number() over (order by c.issue_date, c.number, c.id)::integer as rn, s.st ->> 'result' as result,
      jsonb_build_object(
        'documentId', c.id, 'dealId', c.deal_id, 'dealReference', d.reference, 'kind', c.kind, 'number', c.number,
        'svcCode', substring(c.number from '-([A-Z]{3})-(?:INV|CN)-[0-9]+$'),
        'forText', coalesce(c.content ->> 'forText', c.content -> 'lines' -> 0 ->> 'label'),
        'totalPaise', c.total_paise::text, 'issueDate', c.issue_date,
        'result', s.st ->> 'result',
        'officialRefs', coalesce((select jsonb_agg(jsonb_build_object('refId', l ->> 'refId', 'invoiceRef', l ->> 'invoiceRef',
                                    'invoiceDate', l ->> 'invoiceDate', 'officialTotalPaise', l ->> 'officialTotalPaise'))
                                  from jsonb_array_elements(s.st -> 'links') l), '[]'::jsonb),
        'officialTotalPaise', s.st ->> 'officialTotalPaise', 'differencePaise', s.st ->> 'differencePaise',
        'reason', s.st ->> 'reason', 'daysWaiting', s.st -> 'daysWaiting') as j
    from public.customer_documents c
    join public.deals d on d.id = c.deal_id
    cross join lateral (select authz.bill_official_state(c) as st) s
    where c.branch_id = p_branch.id and c.kind in ('invoice', 'credit_note') and c.status = 'released'
      and c.issue_date >= p_month and c.issue_date < (p_month + interval '1 month')::date
      and d.is_synthetic = p_syn
  )
  select count(*)::integer,
         count(*) filter (where b.result = 'matched')::integer,
         count(*) filter (where b.result = 'total_differs')::integer,
         count(*) filter (where b.result = 'not_paired')::integer,
         count(*) filter (where b.result = 'grouped_differently')::integer,
         count(*) filter (where b.result = 'no_official')::integer,
         count(*) filter (where b.result = 'total_not_typed')::integer,
         coalesce(jsonb_agg(b.j order by b.rn) filter (where b.rn <= c_cap), '[]'::jsonb)
    into v_total, v_matched, v_differs, v_not_paired, v_grouped, v_none, v_not_typed, v_rows
  from base b;

  v_pct := case when v_total > 0 then round(100.0 * (v_total - v_not_paired) / v_total, 1)::text end;
  v_match_pct := case when v_matched + v_differs > 0 then round(100.0 * v_matched / (v_matched + v_differs), 1)::text end;
  v_one_pct := case when v_total - v_not_paired - v_none > 0
                    then round(100.0 * (v_matched + v_differs + v_not_typed) / (v_total - v_not_paired - v_none), 1)::text end;
  v_counts := jsonb_build_object('total', v_total, 'matched', v_matched, 'totalDiffers', v_differs, 'notPaired', v_not_paired,
    'groupedDifferently', v_grouped, 'noOfficial', v_none, 'totalNotTyped', v_not_typed);

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'invoiceRef', x.invoice_ref, 'invoiceDate', x.invoice_date, 'totalPaise', x.total_paise::text,
           'reasonCode', x.reason_code, 'note', x.note, 'rowVersion', x.row_version, 'createdAt', x.created_at,
           'createdByName', authz.finance_name(x.created_by))
           order by x.invoice_date, x.invoice_ref), '[]'::jsonb)
    into v_extras
  from public.bill_pilot_official_extras x
  where x.branch_id = p_branch.id and x.status = 'active' and x.is_synthetic = p_syn
    and x.invoice_date >= p_month and x.invoice_date < (p_month + interval '1 month')::date;

  return jsonb_build_object('branchId', p_branch.id, 'branchName', p_branch.name, 'month', to_char(p_month, 'YYYY-MM'),
    'isPilotBranch', p_branch.id = any(authz.bill_pilot_branch_ids(p_branch.legal_entity_id)),
    'viewer', p_viewer, 'canEdit', p_viewer = 'accounts' and authz.cdoc_enabled(p_branch.legal_entity_id),
    'counts', v_counts, 'pairedPercent', v_pct, 'matchedPercent', v_match_pct, 'oneToOnePercent', v_one_pct,
    'rows', v_rows, 'truncated', v_total > c_cap, 'extras', v_extras);
end;
$$;

-- Who may read the check of a branch: 'accounts' | 'manager' | null.
create function authz.bill_pilot_viewer(p_branch public.branches) returns text
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_branch.id is null or not coalesce(authz.session_ok(), false) or authz.acct_synthetic() is null
     or authz.refund_pfv(p_branch.legal_entity_id) then
    return null;
  end if;
  if p_branch.legal_entity_id = any(authz.acct_a_entities()) then
    return 'accounts';
  end if;
  if p_branch.id = any(authz.acct_m_branches()) then
    return 'manager';
  end if;
  return null;
end;
$$;

create function authz.bill_pilot_month(p_month text) returns date
language plpgsql stable set search_path = '' as $$
declare
  v date;
begin
  if p_month is null or p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'month';
  end if;
  v := to_date(p_month || '-01', 'YYYY-MM-DD');
  if v < date '2000-01-01' or v > date_trunc('month', authz.finance_today())::date then
    raise exception 'invalid_input' using errcode = '22023', hint = 'month';
  end if;
  return v;
end;
$$;

create function public.bill_pilot_check(p_branch_id uuid, p_month text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_branch public.branches%rowtype;
  v_viewer text;
  v_month date;
begin
  if p_branch_id is null then
    return null;
  end if;
  select * into v_branch from public.branches b where b.id = p_branch_id;
  v_viewer := authz.bill_pilot_viewer(v_branch);
  if v_viewer is null then
    return null;
  end if;
  v_month := authz.bill_pilot_month(p_month);
  return authz.bill_pilot_check_core(v_branch, v_month, authz.acct_synthetic(), v_viewer);
end;
$$;

create function public.bill_pilot_check_export(p_branch_id uuid, p_month text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_branch public.branches%rowtype;
  v_viewer text;
  v_month date;
  v_result jsonb;
begin
  if p_branch_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'branchId';
  end if;
  select * into v_branch from public.branches b where b.id = p_branch_id;
  v_viewer := authz.bill_pilot_viewer(v_branch);
  if v_viewer is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_month := authz.bill_pilot_month(p_month);
  v_result := authz.bill_pilot_check_core(v_branch, v_month, authz.acct_synthetic(), v_viewer);
  perform authz.write_audit('accounts.bill_pilot.exported', v_branch.legal_entity_id, v_branch.id, 'branch', v_branch.id, null,
    jsonb_build_object('branchId', v_branch.id, 'month', p_month, 'rowCount', (v_result -> 'counts' ->> 'total')::integer,
      'extraCount', jsonb_array_length(v_result -> 'extras'), 'viewer', v_viewer));
  return v_result;
end;
$$;

comment on function public.bill_pilot_check(uuid, text) is
  'Billing S4 pilot: one month of released bills of a branch with their official invoice pairing; Accounts and branch Manager only.';
comment on function public.bill_pilot_check_export(uuid, text) is
  'Billing S4 pilot: the Pilot check for the CSV download, with an audit row; Accounts and branch Manager only.';

revoke all on function authz.bill_pilot_branch_ids(uuid), authz.bill_pilot_check_core(public.branches, date, boolean, text),
  authz.bill_pilot_viewer(public.branches), authz.bill_pilot_month(text)
  from public, anon, authenticated, service_role;
revoke all on function public.bill_pilot_check(uuid, text), public.bill_pilot_check_export(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.bill_pilot_check(uuid, text), public.bill_pilot_check_export(uuid, text) to authenticated;

commit;
