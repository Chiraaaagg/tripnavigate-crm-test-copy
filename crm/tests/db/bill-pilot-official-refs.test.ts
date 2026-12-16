import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ACC2, DEAL, DEAL2, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SALES_B, SUPER, accHelpers, dayFrom, rid, today } from './acc-support';

/**
 * Bills per service (issues batch 6, ported from the billing branch's S4),
 * migrations 20261221000700..0750: official invoice numbers on bills, the
 * pilot list "Official invoices without a CRM bill", the Pilot check, the
 * Bills list by Deal and the Deal bill summary.
 *
 * Bills are inserted directly as the owner inside each rolled-back
 * transaction (SYNTHETIC FIXTURE STEP): these suites test the official
 * number layer, not the bill engine (20261221000600..0640), so they do not
 * depend on bill groups or the release path. Any check constraint naming
 * bill_group_id is lifted inside the same rolled-back transaction. The batch 6
 * additions to these reads (discountPaise, dealCompleted, the ready filter) are
 * in bill-discounts.test.ts and bill-completed.test.ts.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = accHelpers(() => db);
const { one, owner, refused, refusedHint } = h;

const SQL = {
  add: 'select public.bill_official_ref_add($1, $2::jsonb, $3) as r',
  none: 'select public.bill_official_none_mark($1, $2, $3) as r',
  withdraw: 'select public.bill_official_ref_withdraw($1, $2, $3, $4) as r',
  refs: 'select public.bill_official_refs($1) as r',
  extraAdd: 'select public.bill_pilot_extra_add($1, $2::jsonb, $3) as r',
  extraWithdraw: 'select public.bill_pilot_extra_withdraw($1, $2, $3, $4) as r',
  check: 'select public.bill_pilot_check($1, $2) as r',
  exportCheck: 'select public.bill_pilot_check_export($1, $2) as r',
  summary: 'select public.deal_bill_summary($1) as r',
  list: 'select public.bills_by_deal($1::jsonb, $2, $3) as r',
  setOn: 'select public.admin_set_customer_documents_enabled($1, $2, $3) as r',
} as const;

type AddResult = { outcome: string; refId: string; tallyInvoiceId: string; rowVersion: number; invoiceCreated: boolean; comparison: string;
  differencePaise: string | null };
type State = { result: string; links: Array<{ refId: string; invoiceRef: string; rowVersion: number }>; noOfficial: { refId: string; rowVersion: number } | null;
  officialTotalPaise: string | null; crmTotalPaise: string; differencePaise: string | null; reason: string | null; daysWaiting: number | null };
type Refs = { viewer: string; canEdit: boolean; state: State; history: Array<{ refId: string; withdrawReason: string | null }> };

const DIFF_REASON = 'Synthetic: the old tool added a service charge';
const month = () => today().slice(0, 7);

const docsOn = async (on = true) => one(SUPER, SQL.setOn, [await h.entityId(), on, REASON]);

/** SYNTHETIC FIXTURE STEP: a released bill row, owner SQL, inside the rolled-back transaction. */
async function bill(deal: string, number: string, totalPaise: string, issueDate = today()): Promise<string> {
  await owner(`do $$ declare r record; begin
    for r in select conname from pg_constraint
             where conrelid = 'public.customer_documents'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%bill_group_id%'
    loop execute format('alter table public.customer_documents drop constraint %I', r.conname); end loop; end $$`);
  const id = rid();
  await owner(`insert into public.customer_documents (id, legal_entity_id, branch_id, deal_id, kind, status, number, seq, content, content_sha256,
      source_hash, total_paise, created_by, request_id, released_by, released_at, release_request_id, issue_date)
    select $1, d.legal_entity_id, d.branch_id, d.id, 'invoice', 'released', $3, 1,
      jsonb_build_object('forText', 'Synthetic package', 'lines', '[]'::jsonb), repeat('a', 64), repeat('b', 64), $4::bigint, $5,
      gen_random_uuid(), $5, now(), gen_random_uuid(), $6::date
    from public.deals d where d.id = $2`, [id, deal, number, totalPaise, ACC.userId, issueDate]);
  return id;
}

const fields = (ref: string, extra: Record<string, unknown> = {}) => JSON.stringify({ invoiceRef: ref, invoiceDate: today(), ...extra });
const add = (doc: string, ref: string, extra: Record<string, unknown> = {}, actor = ACC) => one<AddResult>(actor, SQL.add, [doc, fields(ref, extra), rid()]);
const refs = (doc: string, actor = ACC) => one<Refs | null>(actor, SQL.refs, [doc]);
const branchOf = async (deal: string) => (await owner<{ b: string }>('select branch_id as b from public.deals where id = $1', [deal]))[0]!.b;

async function setup(): Promise<void> {
  await h.addAcc2();
  await docsOn();
}

describe('function attributes and table fences', () => {
  it('commands and reads are security definer with an empty search_path, executable by authenticated only; tables closed', async () => {
    const fns = await owner<{ sig: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean; src: string }>(
      `select p.oid::regprocedure::text as sig, p.prosecdef as secdef, p.proconfig as config, p.prosrc as src,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname in ('bill_official_ref_add', 'bill_official_none_mark', 'bill_official_ref_withdraw',
         'bill_official_refs', 'bill_pilot_extra_add', 'bill_pilot_extra_withdraw', 'bill_pilot_check', 'bill_pilot_check_export',
         'deal_bill_summary', 'bills_by_deal')`);
    expect(fns).toHaveLength(10);
    for (const f of fns) {
      expect(f, f.sig).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false });
      expect(f.src, f.sig).not.toMatch(/'40[0-9A-Z]{3}'/);
    }
    const helpers = await owner<{ sig: string; auth: boolean; secdef: boolean; config: string[] | null }>(
      `select p.oid::regprocedure::text as sig, has_function_privilege('authenticated', p.oid, 'execute') as auth,
              p.prosecdef as secdef, p.proconfig as config
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'authz'
         and (p.proname like 'bill\\_official\\_%' or p.proname like 'bill\\_pilot\\_%' or p.proname = 'bill_row_json')`);
    expect(helpers.length).toBeGreaterThan(5);
    for (const f of helpers) expect(f, f.sig).toMatchObject({ auth: false, config: ['search_path=""'] });
    const tables = await owner<{ name: string; rls: boolean; grants: number }>(
      `select c.relname as name, c.relrowsecurity as rls,
              (select count(*)::integer from information_schema.role_table_grants g
               where g.table_schema = 'public' and g.table_name = c.relname and g.grantee in ('anon', 'authenticated', 'service_role')) as grants
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname in ('customer_document_official_refs', 'bill_pilot_official_extras')`);
    expect(tables).toHaveLength(2);
    for (const t of tables) expect(t, t.name).toMatchObject({ rls: true, grants: 0 });
  });
});

describe('official invoice number on a bill', () => {
  it('refuses while bills are switched off', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await refused(ACC, SQL.add, [doc, fields('DTI/2627/01'), rid()], 'documents_off', '55000');
    });
  });

  it('links a new official invoice: matched Tally record, audit rows, safe retry, request conflict', async () => {
    await asOwner(db, async () => {
      await setup();
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      const req = rid();
      const f = fields('DTI/2627/01', { totalPaise: '1000000', sourceNote: 'Synthetic note' });
      const r = await one<AddResult>(ACC, SQL.add, [doc, f, req]);
      expect(r).toMatchObject({ outcome: 'created', invoiceCreated: true, comparison: 'matches', differencePaise: null, rowVersion: 1 });
      // Safe retry: the remembered result; authz.finance_replay marks it outcome 'existing'.
      expect(await one<AddResult>(ACC, SQL.add, [doc, f, req])).toEqual({ ...r, outcome: 'existing' });
      await refused(ACC, SQL.add, [doc, fields('DTI/2627/99'), req], 'request_conflict', 'PT409');
      const [inv] = await owner<{ status: string; official_total_paise: string; source_note: string; deal_id: string }>(
        'select status, official_total_paise::text, source_note, deal_id from public.deal_tally_invoices where id = $1', [r.tallyInvoiceId]);
      expect(inv).toEqual({ status: 'active', official_total_paise: '1000000', source_note: 'Synthetic note', deal_id: DEAL });
      const [tr] = await owner<{ status: string }>(
        `select status from public.tally_records where record_kind = 'tally_gst_invoice' and record_id = $1`, [r.tallyInvoiceId]);
      expect(tr!.status).toBe('matched');
      expect(await h.audits('accounts.tally_invoice_added')).toHaveLength(1);
      const [audit] = await h.audits('accounts.bill_official.linked');
      expect(audit).toMatchObject({ target_type: 'customer_document', target_id: doc });
      expect(JSON.stringify(audit!.details)).not.toMatch(/1000000|DTI/);
      expect((await refs(doc))!.state).toMatchObject({ result: 'matched', officialTotalPaise: '1000000', crmTotalPaise: '1000000' });
      await refused(ACC, SQL.add, [doc, fields('DTI/2627/01', { totalPaise: '1000000' }), rid()], 'already_recorded', '55000');
    });
  });

  it('a different total needs a reason; the difference is kept with its sign', async () => {
    await asOwner(db, async () => {
      await setup();
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await refusedHint(ACC, SQL.add, [doc, fields('DTI/2627/02', { totalPaise: '1012000' }), rid()], 'invalid_input', /^differenceReason$/, '22023');
      const r = await add(doc, 'DTI/2627/02', { totalPaise: '1012000', differenceReason: DIFF_REASON });
      expect(r).toMatchObject({ comparison: 'differs', differencePaise: '12000' });
      expect((await refs(doc))!.state).toMatchObject({ result: 'total_differs', differencePaise: '12000', reason: DIFF_REASON });
    });
  });

  it('checks the typed fields', async () => {
    await asOwner(db, async () => {
      await setup();
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await refusedHint(ACC, SQL.add, [doc, fields('DTI<2627>'), rid()], 'invalid_input', /^invoiceRef$/, '22023');
      await refusedHint(ACC, SQL.add, [doc, JSON.stringify({ invoiceRef: 'DTI/1', invoiceDate: dayFrom(2) }), rid()], 'invalid_input', /^invoiceDate$/);
      await refusedHint(ACC, SQL.add, [doc, fields('DTI/1', { totalPaise: '-5' }), rid()], 'invalid_input', /^totalPaise$/);
      await refusedHint(ACC, SQL.add, [doc, fields('DTI/1', { colour: 'red' }), rid()], 'invalid_input', /^fields$/);
      await refusedHint(ACC, SQL.add, [doc, fields('DTI/1'), null], 'invalid_input', /^requestId$/);
      expect((await refs(doc))!.state).toMatchObject({ result: 'not_paired', daysWaiting: 0 });
    });
  });

  it('one official invoice for two bills of the same Deal is grouped differently; a different date is refused', async () => {
    await asOwner(db, async () => {
      await setup();
      const a = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      const b = await bill(DEAL, 'SYN1-FLT-INV-1', '500000');
      // Fixed past dates in one financial year (2026-27), so the test never crosses a 1 April.
      const first = await one<AddResult>(ACC, SQL.add, [a, JSON.stringify({ invoiceRef: 'DTI/2627/03', invoiceDate: '2026-05-10' }), rid()]);
      expect(first.comparison).toBe('not_typed');
      await refusedHint(ACC, SQL.add, [b, JSON.stringify({ invoiceRef: 'dti 2627 03', invoiceDate: '2026-05-11' }), rid()],
        'official_invoice_differs', /^invoiceDate$/, '55000');
      const second = await one<AddResult>(ACC, SQL.add, [b, JSON.stringify({ invoiceRef: 'dti-2627-03', invoiceDate: '2026-05-10' }), rid()]);
      expect(second).toMatchObject({ invoiceCreated: false, tallyInvoiceId: first.tallyInvoiceId });
      for (const doc of [a, b]) expect((await refs(doc))!.state).toMatchObject({ result: 'grouped_differently', crmTotalPaise: '1500000' });
    });
  });

  it('a number on another Deal is refused', async () => {
    await asOwner(db, async () => {
      await setup();
      const other = await bill(DEAL2, 'SYN2-PKG-INV-1', '700000');
      await add(other, 'DTI/2627/04');
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await refusedHint(ACC, SQL.add, [doc, fields('DTI/2627/04'), rid()], 'official_invoice_on_deal', /^invoiceRef$/, '23505');
    });
  });

  it('"no official invoice" mark, withdraw with history, version check, and the number freed again', async () => {
    await asOwner(db, async () => {
      await setup();
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000', dayFrom(-3));
      expect((await refs(doc))!.state).toMatchObject({ result: 'not_paired', daysWaiting: 3 });
      await refusedHint(ACC, SQL.none, [doc, 'short', rid()], 'invalid_input', /^reason$/);
      const mark = await one<{ refId: string; rowVersion: number }>(ACC, SQL.none, [doc, 'Synthetic: booked before the pilot', rid()]);
      expect((await refs(doc))!.state).toMatchObject({ result: 'no_official', reason: 'Synthetic: booked before the pilot' });
      await refusedHint(ACC, SQL.add, [doc, fields('DTI/2627/05'), rid()], 'wrong_state', /^noOfficial$/, '55000');
      await refused(ACC, SQL.none, [doc, 'Synthetic: booked before the pilot', rid()], 'already_recorded', '55000');
      await refused(ACC, SQL.withdraw, [mark.refId, mark.rowVersion + 1, REASON, rid()], 'version_changed', 'PT409');
      const w = await one<{ status: string; invoiceWithdrawn: boolean }>(ACC, SQL.withdraw, [mark.refId, mark.rowVersion, REASON, rid()]);
      expect(w).toMatchObject({ status: 'withdrawn', invoiceWithdrawn: false });
      const link = await add(doc, 'DTI/2627/05');
      await refusedHint(ACC, SQL.none, [doc, 'Synthetic: no invoice was made', rid()], 'wrong_state', /^linked$/);
      const lw = await one<{ invoiceWithdrawn: boolean }>(ACC, SQL.withdraw, [link.refId, link.rowVersion, REASON, rid()]);
      expect(lw.invoiceWithdrawn).toBe(true);
      expect((await owner<{ status: string }>('select status from public.deal_tally_invoices where id = $1', [link.tallyInvoiceId]))[0]!.status)
        .toBe('withdrawn');
      await refused(ACC, SQL.withdraw, [link.refId, link.rowVersion + 1, REASON, rid()], 'wrong_state', '55000');
      const view = (await refs(doc))!;
      expect(view.state.result).toBe('not_paired');
      expect(view.history.map((x) => x.withdrawReason)).toEqual([REASON, REASON]);
      expect((await add(doc, 'DTI/2627/05')).invoiceCreated).toBe(true);
      expect(await h.audits('accounts.bill_official.withdrawn')).toHaveLength(2);
      expect(await h.audits('accounts.tally_invoice_withdrawn')).toHaveLength(1);
    });
  });

  it('only Accounts without a Purchase, Flight or Visa role may write; the Manager reads; the others read nothing', async () => {
    await asOwner(db, async () => {
      await setup();
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      for (const actor of [ACC2, MANAGER, OWNER, SALES_B, PURCHASE]) {
        await refused(actor, SQL.add, [doc, fields('DTI/2627/06'), rid()], 'not_authorized', '42501');
        await refused(actor, SQL.none, [doc, 'Synthetic: no invoice was made', rid()], 'not_authorized', '42501');
      }
      await add(doc, 'DTI/2627/06');
      expect(await refs(doc, MANAGER)).toMatchObject({ viewer: 'manager', canEdit: false, state: { result: 'total_not_typed' } });
      expect(await refs(doc, ACC)).toMatchObject({ viewer: 'accounts', canEdit: true });
      for (const actor of [ACC2, OWNER, SALES_B, PURCHASE]) expect(await refs(doc, actor), String(actor.userId)).toBeNull();
    });
  });
});

describe('pilot list: official invoices without a CRM bill', () => {
  it('adds, refuses clashes both ways, needs a note for "other", withdraws', async () => {
    await asOwner(db, async () => {
      await setup();
      const branch = await branchOf(DEAL);
      const x = JSON.stringify({ invoiceRef: 'DTI/2627/10', invoiceDate: today(), totalPaise: '250000', reasonCode: 'other_service' });
      const req = rid();
      const r = await one<{ outcome: string; id: string; rowVersion: number }>(ACC, SQL.extraAdd, [branch, x, req]);
      expect(r).toMatchObject({ outcome: 'created', rowVersion: 1 });
      expect(await one(ACC, SQL.extraAdd, [branch, x, req])).toEqual({ ...r, outcome: 'existing' });
      await refusedHint(ACC, SQL.extraAdd, [branch, x, rid()], 'official_invoice_listed', /^invoiceRef$/, '23505');
      const doc = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await refusedHint(ACC, SQL.add, [doc, fields('dti/2627/10'), rid()], 'official_invoice_listed', /^invoiceRef$/, '23505');
      await add(doc, 'DTI/2627/11');
      await refusedHint(ACC, SQL.extraAdd, [branch, JSON.stringify({ invoiceRef: 'DTI/2627/11', invoiceDate: today(), totalPaise: '1',
        reasonCode: 'deal_not_in_crm' }), rid()], 'official_invoice_on_deal', /^invoiceRef$/, '23505');
      await refusedHint(ACC, SQL.extraAdd, [branch, JSON.stringify({ invoiceRef: 'DTI/2627/12', invoiceDate: today(), totalPaise: '1',
        reasonCode: 'other' }), rid()], 'invalid_input', /^note$/);
      await refusedHint(ACC, SQL.extraAdd, [branch, JSON.stringify({ invoiceRef: 'DTI/2627/12', invoiceDate: today(),
        reasonCode: 'other_service' }), rid()], 'invalid_input', /^totalPaise$/);
      for (const actor of [ACC2, MANAGER, PURCHASE, OWNER]) {
        await refused(actor, SQL.extraAdd, [branch, JSON.stringify({ invoiceRef: 'DTI/2627/13', invoiceDate: today(), totalPaise: '1',
          reasonCode: 'before_pilot' }), rid()], 'not_authorized', '42501');
      }
      const w = await one<{ status: string; rowVersion: number }>(ACC, SQL.extraWithdraw, [r.id, 1, REASON, rid()]);
      expect(w).toMatchObject({ status: 'withdrawn', rowVersion: 2 });
      await refused(ACC, SQL.extraWithdraw, [r.id, 2, REASON, rid()], 'wrong_state', '55000');
      expect(await h.audits('accounts.bill_pilot.extra_added')).toHaveLength(1);
      expect(await h.audits('accounts.bill_pilot.extra_withdrawn')).toHaveLength(1);
    });
  });
});

describe('Pilot check', () => {
  it('counts each result, the percentages and the extras; the Manager reads; the export writes an audit row', async () => {
    await asOwner(db, async () => {
      await setup();
      const branch = await branchOf(DEAL);
      const matched = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      const differs = await bill(DEAL, 'SYN1-FLT-INV-1', '500000');
      await bill(DEAL, 'SYN1-VIS-INV-1', '200000');
      const none = await bill(DEAL, 'SYN1-HTL-INV-1', '300000');
      await add(matched, 'DTI/2627/20', { totalPaise: '1000000' });
      await add(differs, 'DTI/2627/21', { totalPaise: '490000', differenceReason: DIFF_REASON });
      await one(ACC, SQL.none, [none, 'Synthetic: insurance only, no invoice', rid()]);
      await one(ACC, SQL.extraAdd, [branch, JSON.stringify({ invoiceRef: 'DTI/2627/22', invoiceDate: today(), totalPaise: '150000',
        reasonCode: 'before_pilot' }), rid()]);
      type Check = { counts: Record<string, number>; pairedPercent: string | null; matchedPercent: string | null; oneToOnePercent: string | null;
        rows: Array<{ number: string; result: string; svcCode: string; forText: string; differencePaise: string | null; officialRefs: unknown[] }>;
        extras: Array<{ invoiceRef: string; reasonCode: string }>; viewer: string; canEdit: boolean; isPilotBranch: boolean; truncated: boolean };
      const c = await one<Check>(ACC, SQL.check, [branch, month()]);
      expect(c.counts).toEqual({ total: 4, matched: 1, totalDiffers: 1, notPaired: 1, groupedDifferently: 0, noOfficial: 1, totalNotTyped: 0 });
      expect(c).toMatchObject({ pairedPercent: '75.0', matchedPercent: '50.0', oneToOnePercent: '100.0', viewer: 'accounts', canEdit: true,
        isPilotBranch: false, truncated: false });
      expect(c.rows.find((r) => r.number === 'SYN1-FLT-INV-1')).toMatchObject({ result: 'total_differs', differencePaise: '-10000', svcCode: 'FLT',
        forText: 'Synthetic package' });
      expect(c.extras).toEqual([expect.objectContaining({ invoiceRef: 'DTI/2627/22', reasonCode: 'before_pilot' })]);
      expect(await one<Check>(MANAGER, SQL.check, [branch, month()])).toMatchObject({ viewer: 'manager', canEdit: false, counts: { total: 4 } });
      for (const actor of [ACC2, PURCHASE, OWNER, SALES_B]) expect(await one(actor, SQL.check, [branch, month()]), String(actor.userId)).toBeNull();
      await refusedHint(ACC, SQL.check, [branch, '2026-13'], 'invalid_input', /^month$/);
      expect((await one<Check>(ACC, SQL.check, [branch, '2000-01'])).counts.total).toBe(0);
      await one(MANAGER, SQL.exportCheck, [branch, month()]);
      const [audit] = await h.audits('accounts.bill_pilot.exported');
      expect(audit!.details).toMatchObject({ month: month(), rowCount: 4, extraCount: 1, viewer: 'manager' });
      await refused(PURCHASE, SQL.exportCheck, [branch, month()], 'not_authorized', '42501');
    });
  });
});

describe('Bills list by Deal and the Deal bill summary', () => {
  it('summary: released bills, billed total, money received, balance and the payment plan; fenced', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      const b = await h.book([HOTEL_ITEM]);
      await h.approveReal(b.versionId);
      await docsOn();
      await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await bill(DEAL, 'SYN1-FLT-INV-1', '500000');
      type Summary = { viewer: string; billedPaise: string; receivedPaise: string; balancePaise: string; bills: unknown[];
        plan: { basis: string | null; instalments: Array<{ state: string; paidPaise: string }> } };
      const s = await one<Summary>(ACC, SQL.summary, [DEAL]);
      expect(s).toMatchObject({ viewer: 'accounts', billedPaise: '1500000', receivedPaise: '0', balancePaise: '1500000' });
      expect(s.bills).toHaveLength(2);
      expect(s.plan.instalments.length).toBeGreaterThan(0);
      for (const i of s.plan.instalments) expect(i).toMatchObject({ state: 'not_paid', paidPaise: '0' });
      expect(await one<Summary>(OWNER, SQL.summary, [DEAL])).toMatchObject({ viewer: 'sales', billedPaise: '1500000' });
      expect(await one<Summary>(MANAGER, SQL.summary, [DEAL])).toMatchObject({ viewer: 'manager' });
      for (const actor of [ACC2, PURCHASE, SALES_B]) expect(await one(actor, SQL.summary, [DEAL]), String(actor.userId)).toBeNull();
    });
  });

  it('list: one group per Deal, filters, search by bill or official number; fenced', async () => {
    await asOwner(db, async () => {
      await setup();
      const a = await bill(DEAL, 'SYN1-PKG-INV-1', '1000000');
      await bill(DEAL2, 'SYN2-PKG-INV-1', '700000');
      await add(a, 'DTI/2627/30', { totalPaise: '1000000' });
      type List = { items: Array<{ dealId: string; billedPaise: string; bills: Array<{ number: string; official: { result: string } | null }> }>;
        hasMore: boolean; nextAfter: string | null };
      const all = await one<List>(ACC, SQL.list, ['{}', null, 25]);
      expect(all.items.map((i) => i.dealId).sort()).toEqual([DEAL, DEAL2].sort());
      expect(all.items.find((i) => i.dealId === DEAL)!.bills[0]).toMatchObject({ number: 'SYN1-PKG-INV-1', official: { result: 'matched' } });
      const unpaired = await one<List>(ACC, SQL.list, [JSON.stringify({ show: 'not_paired' }), null, 25]);
      expect(unpaired.items.map((i) => i.dealId)).toEqual([DEAL2]);
      expect((await one<List>(ACC, SQL.list, [JSON.stringify({ q: 'dti 2627 30' }), null, 25])).items.map((i) => i.dealId)).toEqual([DEAL]);
      expect((await one<List>(ACC, SQL.list, [JSON.stringify({ q: 'syn2-pkg' }), null, 25])).items.map((i) => i.dealId)).toEqual([DEAL2]);
      const page = await one<List>(ACC, SQL.list, ['{}', null, 1]);
      expect(page).toMatchObject({ hasMore: true });
      const next = await one<List>(ACC, SQL.list, ['{}', page.nextAfter, 1]);
      expect(next.items[0]!.dealId).not.toBe(page.items[0]!.dealId);
      await refusedHint(ACC, SQL.list, [JSON.stringify({ show: 'everything' }), null, 25], 'invalid_input', /^show$/);
      for (const actor of [ACC2, PURCHASE, OWNER]) expect(await one(actor, SQL.list, ['{}', null, 25]), String(actor.userId)).toBeNull();
    });
  });
});
