import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { HOTEL_ITEM } from './acc-support';
import { REASON, SUPER } from './acc-support';
import { ACC, DEAL, MANAGER, PURCHASE, SQL3, acc3Helpers, rid } from './acc3-support';

/**
 * Bills per service (issues batch 6, ported from the billing branch, agent B):
 * per-service bills on customer documents (migrations 20261221000600..0640,
 * template cdoc-2).
 *
 * Every scenario runs inside ONE rolled-back owner transaction (asOwner).
 *
 * Names (contract-batch6-billing.md sections 7 and 9):
 * - public.admin_set_bill_pilot_branches(entity, uuid[], reason) (lead,
 *   20261221000410), run by the finance-policy user (SUPER); a Deal is in group
 *   mode when its branch is in the list (or it already has a group bill: D9 a,
 *   sticky).
 * - authz.bill_groups_sync(version) / authz.bill_groups_freeze(version)
 *   (20261221000510) take a booking VERSION id. A Deal whose only land service
 *   is one hotel booking gets one hotel group (svc_code HTL); two hotel
 *   bookings get two.
 * - The approved version's grouping is frozen at "Approve package" (0640
 *   trigger, documents On and group mode) and again before every group draft
 *   (0620). A grouping error there never fails the approval (review M3).
 * - The bill numbering is "<Deal prefix>-<SVC>-INV-<n>".
 * - These bookings are priced as one package (model 1, acc-support helpers):
 *   one group bills the Deal total; several groups get no bill (contract D9:
 *   no draft, no hold; the manual draft is not ready, hint servicePrice).
 *   Bookings priced per service: bill-from-service-prices.test.ts.
 * - Automatic group Invoices are released only when the Deal is completed
 *   (contract D10, 20261221000630 and 0670): bill-completed.test.ts.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = acc3Helpers(() => db);
const { one, owner, refused, refusedHint } = h;

const SQL = {
  markCost: 'select public.customer_document_mark_cost_checked($1, $2, $3) as r',
  // Agent A's commands return void; count(*) keeps the call a plain select.
  sync: 'select count(*) as r from (select authz.bill_groups_sync($1::uuid)) x',
  freeze: 'select count(*) as r from (select authz.bill_groups_freeze($1::uuid)) x',
  setPilot: 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r',
  linkTally: 'select public.customer_document_link_tally($1, $2, $3, $4) as r',
  frozenAt: 'select groups_frozen_at::text as r from public.bill_version_options where booking_version_id = $1',
};

type GroupDoc = {
  id: string; kind: string; status: string; number: string | null; bill_group_id: string | null; svc_code: string | null;
  cost_state: string | null; cost_paise: string | null; cost_checked_by: string | null; cost_checked_at: string | null;
  hold_reasons: string[]; auto_rule: string | null; auto_state: string | null; schema: string; total_paise: string; row_version: number;
  content_sha256: string;
};
const groupDocs = (deal: string = DEAL) => owner<GroupDoc>(
  `select id, kind, status, number, bill_group_id, svc_code, cost_state, cost_paise::text, cost_checked_by, cost_checked_at::text,
          hold_reasons, auto_rule, auto_state, content ->> 'schema' as schema, total_paise::text, row_version, content_sha256
   from public.customer_documents where deal_id = $1 order by created_at, id`, [deal]);
const groups = (deal: string = DEAL) => owner<{ id: string; group_kind: string; svc_code: string; group_no: number }>(
  'select id, group_kind, svc_code, group_no from public.deal_bill_groups where deal_id = $1 order by group_no', [deal]);
const reference = async (deal = DEAL) => (await owner<{ r: string }>('select reference as r from public.deals where id = $1', [deal]))[0]!.r;

const branchOf = async (deal: string) => (await owner<{ b: string }>('select branch_id as b from public.deals where id = $1', [deal]))[0]!.b;
const entityOf = async (deal: string) => (await owner<{ e: string }>('select legal_entity_id as e from public.deals where id = $1', [deal]))[0]!.e;
/** The bill pilot list of the Deal's company, set by the finance-policy user through the lead's command. */
async function setPilot(branchIds: string[], deal: string = DEAL): Promise<void> {
  await one(SUPER, SQL.setPilot, [await entityOf(deal), branchIds, REASON]);
}
/** The Deal's branch joins the bill pilot (group mode). */
async function pilotOn(deal: string = DEAL): Promise<void> {
  await setPilot([await branchOf(deal)], deal);
}
/** Another branch of the same company (the pilot list without the Deal's branch). */
async function otherBranch(deal: string = DEAL): Promise<string> {
  const [row] = await owner<{ id: string }>(
    "select b.id from public.branches b where b.legal_entity_id = $1 and b.id <> $2 and b.status = 'enabled' order by b.id limit 1", [await entityOf(deal), await branchOf(deal)]);
  expect(row, 'a second synthetic branch of the company').toBeDefined();
  return row!.id;
}
const frozenAt = async (versionId: string) => (await owner<{ r: string | null }>(SQL.frozenAt, [versionId]))[0]?.r ?? null;
/** Documents On, pilot On, booking approved by Accounts (no automatic drafts); the approval froze the groups. */
async function groupDeal(items = [HOTEL_ITEM]) {
  await h.people();
  await h.docsOn();
  await pilotOn();
  const b = await h.approvedBooking(DEAL, { items });
  expect(await frozenAt(b.versionId), 'groups frozen at approval').not.toBeNull();
  // A second freeze is a no-op (agent A: sync is a no-op once frozen).
  await owner(SQL.freeze, [b.versionId]);
  return b;
}
async function draftGroup(groupId: string) {
  return one<{ documentId: string; rowVersion: number; contentSha256: string }>(ACC, SQL3.docDraft,
    [DEAL, 'invoice', JSON.stringify({ billGroupId: groupId }), rid()]);
}

describe('bill-docs: function fences', () => {
  it('new helpers are definer functions with an empty search_path, executable by nobody; the cost command by authenticated only', async () => {
    await asOwner(db, async () => {
      const helpers = ['cdoc_group_mode', 'cdoc_group_items', 'cdoc_group_members_same', 'cdoc_group_totals', 'cdoc_group_cost', 'cdoc_day',
        'cdoc_group_lines', 'cdoc_build_group', 'cdoc_doc_build', 'cdoc_hold_hint', 'cdoc_deal_total', 'cdoc_deal_billed', 'cdoc_bill_cost_view',
        'cdoc_new_group_draft', 'cdoc_auto_try_group_draft', 'customer_document_group_counters_guard'];
      for (const name of helpers) {
        const sigs = await h.signatures('authz', name);
        expect(sigs, name).toHaveLength(1);
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await h.canExecute(role, sigs[0]!), `${role} ${name}`).toBe(false);
      }
      const cmd = 'public.customer_document_mark_cost_checked(uuid,integer,uuid)';
      expect(await h.canExecute('authenticated', cmd)).toBe(true);
      expect(await h.canExecute('anon', cmd)).toBe(false);
      expect(await h.canExecute('service_role', cmd)).toBe(false);
      const attrs = await owner<{ name: string; definer: boolean; config: string[] | null }>(
        `select p.proname as name, p.prosecdef as definer, p.proconfig as config from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where (n.nspname = 'authz' and p.proname = any ($1::text[])) or (n.nspname = 'public' and p.proname = 'customer_document_mark_cost_checked')`,
        [helpers.filter((n) => n !== 'cdoc_day' && n !== 'cdoc_hold_hint')]); // two pure text helpers are not definer
      for (const a of attrs) {
        expect(a.definer, a.name).toBe(true);
        expect(a.config ?? [], a.name).toContain('search_path=""');
      }
    });
  });

  it('new tables: RLS on, no table grant to API roles; group counters and cost checks cannot be deleted', async () => {
    await asOwner(db, async () => {
      const rows = await owner<{ t: string; rls: boolean }>(
        `select c.relname as t, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname in ('customer_document_group_counters', 'customer_document_cost_checks')`);
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.rls, r.t).toBe(true);
        for (const role of ['anon', 'authenticated']) {
          const [p] = await owner<{ ok: boolean }>('select has_table_privilege($1, $2, \'select\') as ok', [role, `public.${r.t}`]);
          expect(p!.ok, `${role} ${r.t}`).toBe(false);
        }
      }
    });
  });
});

describe('bill-docs: outside group mode nothing changes', () => {
  it('a Deal whose branch is not in the pilot still gets the Deal-level Invoice (cdoc-1, no group, legacy number)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.approvedBooking();
      const d = await one<{ documentId: string }>(ACC, SQL3.docDraft, [DEAL, 'invoice', '{}', rid()]);
      const [doc] = (await groupDocs()).filter((x) => x.id === d.documentId);
      expect(doc).toMatchObject({ kind: 'invoice', status: 'draft', bill_group_id: null, svc_code: null, cost_state: null, schema: 'cdoc-1' });
      await one(ACC, SQL3.docRelease, [doc!.id, doc!.row_version, doc!.content_sha256, rid()]);
      expect((await groupDocs()).find((x) => x.id === doc!.id)!.number).toBe(`${await reference()}-INV-1`);
    });
  });
});

describe('bill-docs: group mode, manual path', () => {
  it('the Deal-level Invoice is refused (billGroup); the group Invoice is drafted, released as <prefix>-HTL-INV-1 with template cdoc-2', async () => {
    await asOwner(db, async () => {
      await groupDeal();
      const gs = await groups();
      expect(gs).toHaveLength(1);
      expect(gs[0]).toMatchObject({ group_kind: 'hotel', svc_code: 'HTL' });
      await refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', '{}', rid()], 'not_ready', /billGroup/, '55000');
      // A group of another Deal (or no group) is an input error.
      await refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: rid() }), rid()], 'invalid_input', /billGroupId/, '22023');

      const d = await draftGroup(gs[0]!.id);
      let [doc] = await groupDocs();
      expect(doc).toMatchObject({ id: d.documentId, status: 'draft', bill_group_id: gs[0]!.id, svc_code: 'HTL', schema: 'cdoc-2', number: null });
      // Cost is staff-only: the frozen content never carries it.
      const [content] = await owner<{ c: Record<string, unknown> }>('select content as c from public.customer_documents where id = $1', [doc!.id]);
      for (const key of ['cost', 'costPaise', 'costState', 'differencePaise', 'paidPaise', 'balancePaise', 'plan', 'payment']) {
        expect(Object.keys(content!.c), key).not.toContain(key);
      }
      expect(JSON.stringify(content!.c)).not.toMatch(/cost|margin|supplier|difference/i);
      expect(content!.c).toMatchObject({ schema: 'cdoc-2', kind: 'invoice', title: 'Invoice', bill: { code: 'HTL', groupNo: 1 } });
      expect(String(content!.c.totalPaise)).toBe(doc!.total_paise);
      expect(['known', 'not_known']).toContain(doc!.cost_state);

      // One draft per group.
      await refused(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: gs[0]!.id }), rid()], 'already_recorded', '55000');

      await one(ACC, SQL3.docRelease, [doc!.id, doc!.row_version, doc!.content_sha256, rid()]);
      [doc] = await groupDocs();
      expect(doc).toMatchObject({ status: 'released', number: `${await reference()}-HTL-INV-1` });
      const jobs = await owner<{ template_version: string }>('select template_version from public.customer_document_render_jobs where document_id = $1', [doc!.id]);
      expect(jobs.map((j) => j.template_version)).toEqual(['cdoc-2']);
      const counters = await owner<{ svc_code: string; kind: string; last_no: number }>(
        'select svc_code, kind, last_no from public.customer_document_group_counters where deal_id = $1', [DEAL]);
      expect(counters).toEqual([{ svc_code: 'HTL', kind: 'invoice', last_no: 1 }]);
      // One released Invoice per group: a second draft for the same group is refused while the first stands.
      await refused(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: gs[0]!.id }), rid()], 'already_recorded', '55000');
    });
  });

  it('two hotel bookings priced as one package: each group is not ready (servicePrice); nothing is drafted', async () => {
    await asOwner(db, async () => {
      await groupDeal([HOTEL_ITEM, HOTEL_ITEM]);
      const gs = await groups();
      expect(gs.length).toBe(2);
      for (const g of gs) {
        await refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: g.id }), rid()], 'not_ready', /servicePrice/, '55000');
      }
      expect(await groupDocs()).toEqual([]);
    });
  });
});

describe('bill-docs: group mode, automatic drafts at "Approve package"', () => {
  it('approval drafts one group Invoice per group, ready and waiting for the Deal to be completed; the Deal-level Invoice is never drafted', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await pilotOn();
      await h.approvedBooking();
      const docs = await groupDocs();
      const invoices = docs.filter((d) => d.kind === 'invoice');
      expect(invoices).toHaveLength(1);
      // D10: the hotel task is open, so the bill waits as a ready draft (no number yet).
      expect(invoices[0]).toMatchObject({ status: 'draft', auto_state: 'ready', auto_rule: 'inv_on_approval', svc_code: 'HTL', schema: 'cdoc-2',
        number: null });
      expect((await owner<{ c: boolean }>('select authz.deal_completed($1) as c', [DEAL]))[0]!.c).toBe(false);
      expect(invoices[0]!.bill_group_id).not.toBeNull();
      // Replaying the rule adds nothing.
      await owner(SQL3.autoRun, [DEAL, 'inv_on_approval']);
      expect((await groupDocs()).filter((d) => d.kind === 'invoice')).toHaveLength(1);
    });
  });

  it('two hotel bookings priced as one package: no group draft and no hold (D9); nothing waits in the retry list', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await pilotOn();
      await h.approvedBooking(DEAL, { items: [HOTEL_ITEM, HOTEL_ITEM] });
      expect((await groups()).length).toBe(2);
      expect((await owner<{ s: string }>('select authz.bill_price_state($1, true) as s',
        [(await owner<{ v: string }>(`select id as v from public.booking_versions where deal_id = $1 and status = 'confirmed'`, [DEAL]))[0]!.v]))[0]!.s)
        .toBe('not_priced_per_service');
      expect((await groupDocs()).filter((d) => d.kind === 'invoice')).toEqual([]);
      await owner(SQL3.autoRun, [DEAL, 'inv_on_approval']);
      expect((await groupDocs()).filter((d) => d.kind === 'invoice')).toEqual([]);
      expect((await h.pending()).filter((p) => p.deal_id === DEAL)).toEqual([]);
    });
  });
});

describe('bill-docs: the pilot list (contract D9)', () => {
  it('approval with automatic bills Off still freezes the grouping, so "Create bill" has its group', async () => {
    await asOwner(db, async () => {
      const b = await groupDeal();
      expect(await groups()).toHaveLength(1);
      expect(await frozenAt(b.versionId)).not.toBeNull();
      expect(await groupDocs()).toEqual([]);
    });
  });

  it('review M3: a grouping error at "Approve package" never fails the approval; the next freeze makes the groups', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await pilotOn();
      // SYNTHETIC FAULT (rolled back with the scenario): every new bill group row is refused.
      await owner('alter table public.deal_bill_groups add constraint b6_test_groups_fail check (group_no < 0) not valid');
      const b = await h.approvedBooking();
      const [review] = await owner<{ status: string }>('select status from public.accounts_booking_reviews where booking_version_id = $1', [b.versionId]);
      expect(review!.status, 'the approval went through').toBe('approved');
      expect(await frozenAt(b.versionId)).toBeNull();
      expect(await groups()).toEqual([]);
      expect((await h.pending()).filter((p) => p.deal_id === DEAL), 'automatic bills Off: nothing queued').toEqual([]);
      // The fault gone, the freeze (as before a manual draft) makes the groups.
      await owner('alter table public.deal_bill_groups drop constraint b6_test_groups_fail');
      await owner(SQL.freeze, [b.versionId]);
      expect(await groups()).toHaveLength(1);
      expect(await frozenAt(b.versionId)).not.toBeNull();
    });
  });

  it('a Deal whose grouping was never frozen: the manual draft freezes it first (D4)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      // Approved while the pilot list is empty: not in group mode, nothing frozen.
      const b = await h.approvedBooking();
      expect(await frozenAt(b.versionId)).toBeNull();
      await pilotOn();
      // Agent A's plan written without freezing (as A's own commands may do).
      await owner(SQL.sync, [b.versionId]);
      expect(await frozenAt(b.versionId)).toBeNull();
      const [g] = await groups();
      expect(g).toBeDefined();
      const d = await draftGroup(g!.id);
      expect((await groupDocs()).find((x) => x.id === d.documentId)).toMatchObject({ status: 'draft', bill_group_id: g!.id });
      expect(await frozenAt(b.versionId)).not.toBeNull();
    });
  });

  it('a branch taken off the list after a group bill keeps the Deal in group mode: the Deal-level Invoice stays refused', async () => {
    await asOwner(db, async () => {
      await groupDeal();
      const [g] = await groups();
      const d = await draftGroup(g!.id);
      await one(ACC, SQL3.docRelease, [d.documentId, d.rowVersion, d.contentSha256, rid()]);
      await setPilot([await otherBranch()]);
      const [mode] = await owner<{ m: boolean }>('select authz.cdoc_group_mode($1) as m', [DEAL]);
      expect(mode!.m).toBe(true);
      await refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', '{}', rid()], 'not_ready', /billGroup/, '55000');
    });
  });

  it('a branch not on a non-empty list gets no bill: no automatic Invoice, the manual one refused (pilotBranch)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await setPilot([await otherBranch()]);
      await h.approvedBooking();
      expect((await groupDocs()).filter((d) => d.kind === 'invoice')).toEqual([]);
      await owner(SQL3.autoRun, [DEAL, 'inv_on_approval']);
      expect((await groupDocs()).filter((d) => d.kind === 'invoice')).toEqual([]);
      await refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', '{}', rid()], 'not_ready', /pilotBranch/, '55000');
    });
  });
});

describe('bill-docs: no Tally GST number on a group bill (D3)', () => {
  it('link_tally on a group bill is refused wrong_state (billGroup); the bill content has no gstInvoiceNumber', async () => {
    await asOwner(db, async () => {
      await groupDeal();
      const [g] = await groups();
      const d = await draftGroup(g!.id);
      await refusedHint(ACC, SQL.linkTally, [d.documentId, rid(), d.rowVersion, rid()], 'wrong_state', /billGroup/, '55000');
      const [content] = await owner<{ n: unknown }>(`select content -> 'gstInvoiceNumber' as n from public.customer_documents where id = $1`,
        [d.documentId]);
      expect(content!.n ?? null).toBeNull();
    });
  });
});

describe('bill-docs: Mark cost as checked', () => {
  it('Accounts only; records who checked, one cost-check row and one audit; safe retry; the bill total never changes', async () => {
    await asOwner(db, async () => {
      await groupDeal();
      const [g] = await groups();
      await draftGroup(g!.id);
      let [doc] = await groupDocs();
      const before = { total: doc!.total_paise, sha: doc!.content_sha256 };
      for (const actor of [MANAGER, PURCHASE]) {
        await refused(actor, SQL.markCost, [doc!.id, doc!.row_version, rid()], 'not_authorized', '42501');
      }
      await refused(ACC, SQL.markCost, [doc!.id, doc!.row_version, null], 'invalid_input', '22023');
      const req = rid();
      const r = await one<{ outcome: string; documentId: string }>(ACC, SQL.markCost, [doc!.id, doc!.row_version, req]);
      expect(r).toMatchObject({ outcome: 'updated', documentId: doc!.id });
      // Same request again: the remembered result, no second row (authz.finance_replay marks it outcome 'existing').
      expect(await one(ACC, SQL.markCost, [doc!.id, doc!.row_version, req])).toEqual({ ...r, outcome: 'existing' });
      [doc] = await groupDocs();
      expect(doc!.cost_checked_by).toBe(ACC.userId);
      expect(doc!.cost_checked_at).not.toBeNull();
      expect({ total: doc!.total_paise, sha: doc!.content_sha256 }).toEqual(before);
      const checks = await owner<{ checked_by: string; cost_state: string }>(
        'select checked_by, cost_state from public.customer_document_cost_checks where document_id = $1', [doc!.id]);
      expect(checks).toEqual([{ checked_by: ACC.userId, cost_state: doc!.cost_state }]);
      const audits = await h.audits('accounts.customer_document.cost_checked');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toMatchObject({ documentId: doc!.id, costState: doc!.cost_state });
      // Old row version: conflict.
      await refused(ACC, SQL.markCost, [doc!.id, doc!.row_version - 1, rid()], 'version_changed', 'PT409');
      // Released bill: still allowed (only the cost columns move).
      await one(ACC, SQL3.docRelease, [doc!.id, doc!.row_version, doc!.content_sha256, rid()]);
      [doc] = await groupDocs();
      await one(ACC, SQL.markCost, [doc!.id, doc!.row_version, rid()]);
      expect(await owner('select 1 from public.customer_document_cost_checks where document_id = $1', [doc!.id])).toHaveLength(2);
      // The cost-check rows cannot be changed or removed.
      await expectDbError(db, () => owner('delete from public.customer_document_cost_checks where document_id = $1', [doc!.id]), {});
    });
  });

  it('a Deal-level document is the wrong state for a cost check', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.approvedBooking();
      const d = await one<{ documentId: string; rowVersion: number }>(ACC, SQL3.docDraft, [DEAL, 'invoice', '{}', rid()]);
      await refused(ACC, SQL.markCost, [d.documentId, d.rowVersion, rid()], 'wrong_state', '55000');
    });
  });
});
