import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { FLIGHT, OWNER, REASON, SUPER } from './acc-support';
import { ACC, ACC2, DEAL, MANAGER, PURCHASE, SQL3, acc3Helpers, rid } from './acc3-support';
import { LEG_DEL_GOI, LEG_GOI_JDH, LEG_JDH_DEL, typedFlight } from './flight-support';
import { model2Helpers } from '../fixtures/billing/model2';

/**
 * Bills per service (issues batch 6, ported from the billing branch, agent B):
 * "Split ticket cost" (billing build contract section 2.1, owner decision D8 of
 * 3 Dec 2026; migrations 20261221000610, 0650 and 0660).
 *
 * One ticket confirmation of the Flight desk over two separately billed
 * flights is allowed; both flight bills are held flight_cost_split_needed
 * until Accounts splits the batch's cost (and, on a flight-only Deal, its
 * customer total) between them.
 *
 * Every scenario runs inside ONE rolled-back owner transaction (asOwner).
 *
 * Setup (issues batch 6):
 * - public.admin_set_bill_pilot_branches(entity, uuid[], reason)
 *   (20261221000410) is run by the finance-policy user (SUPER).
 * - Separate ticket bookings need a version priced per service (model 2,
 *   20261221000520, contract D9), so the Deal is a booking form draft opened
 *   with the workflow switch service_prices On, every flight priced per
 *   traveller (tests/fixtures/billing/model2.ts). The branch's switch
 *   admin_set_service_prices and its typed price box are gone (D8).
 * - public.bill_flights_separate_save(version, rowVersion, true) gives each
 *   flight booking its own group (group_key FLT:<item id>). The Deal is
 *   flight-only, so its bills follow the Flight desk's ticket totals (owner
 *   answer 3 b), not the selling lines.
 * - The approval trigger (20261221000640) freezes the grouping at "Approve package".
 * - One "Confirm tickets" may tick sectors of several flight bookings of the
 *   Deal (20261201000210:258-276).
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = acc3Helpers(() => db);
const m2 = model2Helpers(h, () => db);
const { one, owner, refused, refusedHint } = h;

const SQL = {
  save: 'select public.bill_flight_batch_split_save($1, $2::jsonb, $3, $4) as r',
  read: 'select public.bill_flight_splits($1) as r',
  setPilot: 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r',
  separate: 'select public.bill_flights_separate_save($1, $2, $3) as r',
};

const FLIGHT_A = { type: 'flight', facts: typedFlight([LEG_JDH_DEL]), budget: '3000000' };
const FLIGHT_B = { type: 'flight', facts: typedFlight([LEG_DEL_GOI]), budget: '3000000' };
// The trip of the fixture ends on 13 December (acc-support TRIP); the return leg flies that day (service_dates_outside_trip).
const FLIGHT_C = { type: 'flight', facts: typedFlight([{ ...LEG_GOI_JDH, date: '2026-12-13' }]), budget: '3000000' };
const SPLIT_REASON = 'Synthetic split of one shared ticket confirmation';

const entityOf = async () => (await owner<{ e: string }>('select legal_entity_id as e from public.deals where id = $1', [DEAL]))[0]!.e;
const branchOf = async () => (await owner<{ b: string }>('select branch_id as b from public.deals where id = $1', [DEAL]))[0]!.b;
const versionRv = async (versionId: string) =>
  (await owner<{ v: number }>('select row_version as v from public.booking_versions where id = $1', [versionId]))[0]!.v;

type Batch = { id: string; cost: string; customer: string | null; kind: string };
const batchRow = async (id: string): Promise<Batch> => (await owner<Batch>(
  'select id, supplier_cost_paise::text as cost, customer_total_paise::text as customer, deal_kind as kind from public.flight_ticket_batches where id = $1',
  [id]))[0]!;
const totals = (versionId: string) => owner<{ group_id: string; total_paise: string; hold_code: string | null }>(
  'select group_id, total_paise::text, hold_code from authz.cdoc_group_totals($1, $2)', [DEAL, versionId]);
const cost = async (groupId: string, versionId: string) =>
  (await owner<{ c: { state: string; paise: string | null } }>('select authz.cdoc_group_cost($1, $2) as c', [groupId, versionId]))[0]!.c;
const halves = (paise: string): [string, string] => {
  const all = BigInt(paise);
  const first = all / 2n;
  return [first.toString(), (all - first).toString()];
};

/**
 * A flight-only Deal with three separately billed flights (A, B, C), approved
 * by Accounts with documents On and the Deal's branch in the bill pilot. One
 * ticket confirmation covers A and B (shared); C has its own.
 */
async function sharedDeal() {
  await h.people();
  await h.docsOn();
  const entity = await entityOf();
  await one(SUPER, SQL.setPilot, [entity, [await branchOf()], REASON]);
  const d = await m2.draft2([FLIGHT_A, FLIGHT_B, FLIGHT_C].map((f) => ({ type: 'flight' as const, facts: f.facts, budget: f.budget, unitPaise: '777700' })),
    { idProofs: false });
  await one(OWNER, SQL.separate, [d.versionId, await versionRv(d.versionId), true]);
  const lines = await owner<{ group_ref: string }>('select group_ref from authz.bill_price_lines($1) order by group_no', [d.versionId]);
  expect(lines, 'three flight groups').toHaveLength(3);
  const b = await h.confirmDraft({ versionId: d.versionId, rowVersion: await versionRv(d.versionId), itemIds: d.itemIds, deal: d.deal });
  await h.approveReal(b.versionId, DEAL);

  const members = await owner<{ item: string; group: string }>(
    'select service_item_id as item, bill_group_id as "group" from public.bill_group_members where booking_version_id = $1', [b.versionId]);
  const groupOf = (itemId: string) => members.find((m) => m.item === itemId)!.group;
  const [gA, gB, gC] = b.itemIds.map(groupOf);
  expect(new Set([gA, gB, gC]).size, 'one bill group per flight').toBe(3);

  await h.addFlightPeople();
  const [task] = await owner<{ a: string | null }>(
    `select assignee_user_id as a from public.fulfilment_tasks where deal_id = $1 and department = 'flight' order by created_at, id limit 1`, [DEAL]);
  if (!task?.a) await h.claim(FLIGHT, DEAL);
  const supplierId = await h.flightSupplier();
  await h.approvedBank(supplierId);
  const sectors = await owner<{ id: string; item: string }>(
    `select id, service_item_id as item from public.flight_sectors where service_item_id = any ($1::uuid[]) and status = 'active'
     order by depart_date, created_at, id`, [b.itemIds]);
  const sectorOf = (itemId: string) => sectors.find((s) => s.item === itemId)!.id;
  const shared = await h.confirmTickets({ sectorIds: [sectorOf(b.itemIds[0]!), sectorOf(b.itemIds[1]!)], supplierId, seqs: [1] });
  const own = await h.confirmTickets({ sectorIds: [sectorOf(b.itemIds[2]!)], supplierId, seqs: [1] });
  return { versionId: b.versionId, gA: gA!, gB: gB!, gC: gC!, shared: await batchRow(shared.batchId), own: await batchRow(own.batchId) };
}

/** Valid lines for the shared batch: half each (the odd paisa to B). */
function goodLines(s: Awaited<ReturnType<typeof sharedDeal>>) {
  const [costA, costB] = halves(s.shared.cost);
  const [custA, custB] = halves(s.shared.customer ?? '0');
  return [
    { billGroupId: s.gA, costPaise: costA, customerTotalPaise: custA },
    { billGroupId: s.gB, costPaise: costB, customerTotalPaise: custB },
  ];
}

describe('flight split: fences', () => {
  it('the command and the read are executable by authenticated only; the helpers by nobody; the table has RLS and no grant', async () => {
    await asOwner(db, async () => {
      for (const sig of ['public.bill_flight_batch_split_save(uuid,jsonb,text,uuid)', 'public.bill_flight_splits(uuid)']) {
        expect(await h.canExecute('authenticated', sig), sig).toBe(true);
        expect(await h.canExecute('anon', sig), sig).toBe(false);
        expect(await h.canExecute('service_role', sig), sig).toBe(false);
      }
      for (const name of ['cdoc_flight_batch_groups', 'cdoc_bill_candidates', 'cdoc_bill_for_text', 'cdoc_bill_groups_on_approval',
        'cdoc_auto_on_flight_batch', 'bill_flight_batch_splits_guard']) {
        const sigs = await h.signatures('authz', name);
        expect(sigs, name).toHaveLength(1);
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await h.canExecute(role, sigs[0]!), `${role} ${name}`).toBe(false);
      }
      const [t] = await owner<{ rls: boolean }>(
        `select c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = 'bill_flight_batch_splits'`);
      expect(t!.rls).toBe(true);
      for (const role of ['anon', 'authenticated']) {
        const [p] = await owner<{ ok: boolean }>(`select has_table_privilege($1, 'public.bill_flight_batch_splits', 'select') as ok`, [role]);
        expect(p!.ok, role).toBe(false);
      }
    });
  });
});

describe('flight split: one ticket confirmation over two flight bills', () => {
  it('both touched bills are held (cost not known, flight-only total 0); the other flight bill is not held', async () => {
    await asOwner(db, async () => {
      const s = await sharedDeal();
      expect(s.shared.kind).toBe('flight_only');
      const t = await totals(s.versionId);
      const byGroup = (g: string) => t.find((x) => x.group_id === g)!;
      for (const g of [s.gA, s.gB]) expect(byGroup(g), g).toMatchObject({ total_paise: '0', hold_code: 'flight_cost_split_needed' });
      expect(byGroup(s.gC)).toMatchObject({ total_paise: s.own.customer, hold_code: null });
      for (const g of [s.gA, s.gB]) expect((await cost(g, s.versionId)).state, g).toBe('not_known');
      expect(await cost(s.gC, s.versionId)).toEqual({ state: 'known', paise: s.own.cost });
      // Manual bills: the held ones are refused, the other one is drafted.
      for (const g of [s.gA, s.gB]) {
        await refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: g }), rid()], 'not_ready', /flightSplit/, '55000');
      }
      await one(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: s.gC }), rid()]);
    });
  });

  it('the read: shared batches only, its groups and sectors; Accounts can edit, the Manager reads, everyone else gets null', async () => {
    await asOwner(db, async () => {
      const s = await sharedDeal();
      type Read = { dealId: string; canEdit: boolean; batches: Array<{ batchId: string; costPaise: string; customerTotalPaise: string | null;
        needsSplit: boolean; split: unknown; groups: Array<{ billGroupId: string; svcCode: string; forText: string; documentId: string | null;
          sectors: Array<{ from: string; to: string; date: string }> }> }> };
      const acc = await one<Read>(ACC, SQL.read, [DEAL]);
      expect(acc).toMatchObject({ dealId: DEAL, canEdit: true });
      expect(acc.batches).toHaveLength(1);
      const [batch] = acc.batches;
      expect(batch).toMatchObject({ batchId: s.shared.id, costPaise: s.shared.cost, customerTotalPaise: s.shared.customer, needsSplit: true, split: null });
      expect(batch!.groups.map((g) => g.billGroupId).sort()).toEqual([s.gA, s.gB].sort());
      for (const g of batch!.groups) {
        expect(g).toMatchObject({ svcCode: 'FLT', forText: 'Air tickets', documentId: null });
        expect(g.sectors).toHaveLength(1);
      }
      const mgr = await one<Read>(MANAGER, SQL.read, [DEAL]);
      expect(mgr).toMatchObject({ canEdit: false });
      expect(mgr.batches).toHaveLength(1);
      for (const actor of [OWNER, FLIGHT, PURCHASE, ACC2]) expect(await one(actor, SQL.read, [DEAL])).toBeNull();
    });
  });

  it('refusals: other roles, unknown or unshared batch, bad lines, wrong sums, short reason', async () => {
    await asOwner(db, async () => {
      const s = await sharedDeal();
      const good = JSON.stringify(goodLines(s));
      for (const actor of [FLIGHT, OWNER, MANAGER, PURCHASE, ACC2]) {
        await refused(actor, SQL.save, [s.shared.id, good, SPLIT_REASON, rid()], 'not_authorized', '42501');
      }
      await refused(ACC, SQL.save, [rid(), good, SPLIT_REASON, rid()], 'not_found', 'P0002');
      await refusedHint(ACC, SQL.save, [s.shared.id, good, SPLIT_REASON, null], 'invalid_input', /requestId/, '22023');
      await refusedHint(ACC, SQL.save, [s.own.id, JSON.stringify([{ billGroupId: s.gC, costPaise: s.own.cost, customerTotalPaise: s.own.customer }]),
        SPLIT_REASON, rid()], 'wrong_state', /batchId/, '55000');
      await refusedHint(ACC, SQL.save, [s.shared.id, good, 'short', rid()], 'invalid_input', /reason/, '22023');
      const [a, b] = goodLines(s);
      await refusedHint(ACC, SQL.save, [s.shared.id, JSON.stringify([a]), SPLIT_REASON, rid()], 'invalid_input', /lines/, '22023');
      await refusedHint(ACC, SQL.save, [s.shared.id, JSON.stringify([a, { ...b, billGroupId: s.gC }]), SPLIT_REASON, rid()],
        'invalid_input', /billGroupId/, '22023');
      await refusedHint(ACC, SQL.save, [s.shared.id, JSON.stringify([a, { ...b, costPaise: (BigInt(b!.costPaise) + 1n).toString() }]), SPLIT_REASON, rid()],
        'invalid_input', /costPaise/, '22023');
      await refusedHint(ACC, SQL.save, [s.shared.id, JSON.stringify([a, { billGroupId: b!.billGroupId, costPaise: b!.costPaise }]), SPLIT_REASON, rid()],
        'invalid_input', /customerTotalPaise/, '22023');
      expect(await owner('select 1 from public.bill_flight_batch_splits where batch_id = $1', [s.shared.id])).toEqual([]);
    });
  });

  it('Accounts saves the split: both holds clear, the amounts add up to the batch, the audit has no amounts, a retry is safe', async () => {
    await asOwner(db, async () => {
      const s = await sharedDeal();
      const lines = goodLines(s);
      const req = rid();
      const r = await one<{ outcome: string; batchId: string; splitNo: number; lines: unknown[] }>(ACC, SQL.save,
        [s.shared.id, JSON.stringify(lines), SPLIT_REASON, req]);
      expect(r).toMatchObject({ outcome: 'saved', batchId: s.shared.id, splitNo: 1 });
      expect(r.lines).toHaveLength(2);
      // Safe retry: the remembered result; authz.finance_replay marks it outcome 'existing'.
      expect(await one(ACC, SQL.save, [s.shared.id, JSON.stringify(lines), SPLIT_REASON, req])).toEqual({ ...r, outcome: 'existing' });

      const t = await totals(s.versionId);
      for (const line of lines) {
        expect(t.find((x) => x.group_id === line.billGroupId), line.billGroupId).toMatchObject({ total_paise: line.customerTotalPaise, hold_code: null });
        expect(await cost(line.billGroupId, s.versionId)).toEqual({ state: 'known', paise: line.costPaise });
      }
      expect(BigInt(lines[0]!.costPaise) + BigInt(lines[1]!.costPaise)).toBe(BigInt(s.shared.cost));
      expect(t.find((x) => x.group_id === s.gC)).toMatchObject({ total_paise: s.own.customer, hold_code: null });

      const read = await one<{ batches: Array<{ needsSplit: boolean; split: { splitNo: number; lines: unknown[] } | null }> }>(ACC, SQL.read, [DEAL]);
      expect(read.batches[0]).toMatchObject({ needsSplit: false, split: { splitNo: 1 } });
      expect(read.batches[0]!.split!.lines).toHaveLength(2);

      const audits = await h.audits('accounts.bill_flight_split.saved');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toMatchObject({ batchId: s.shared.id, splitNo: 1 });
      h.expectNoAmountIn(audits[0]!.details, [s.shared.cost, s.shared.customer ?? '0', ...lines.flatMap((l) => [l.costPaise, l.customerTotalPaise])],
        'split audit');

      // The split rows cannot be removed.
      await expectDbError(db, () => owner('delete from public.bill_flight_batch_splits where batch_id = $1', [s.shared.id]), {});
    });
  });

  it('a new split supersedes the old one until a touched bill is released on it; then it is refused (replace the bill first)', async () => {
    await asOwner(db, async () => {
      const s = await sharedDeal();
      const lines = goodLines(s);
      await one(ACC, SQL.save, [s.shared.id, JSON.stringify(lines), SPLIT_REASON, rid()]);
      const swapped = [{ ...lines[0]!, costPaise: lines[1]!.costPaise, customerTotalPaise: lines[1]!.customerTotalPaise },
        { ...lines[1]!, costPaise: lines[0]!.costPaise, customerTotalPaise: lines[0]!.customerTotalPaise }];
      const second = await one<{ splitNo: number }>(ACC, SQL.save, [s.shared.id, JSON.stringify(swapped), SPLIT_REASON, rid()]);
      expect(second.splitNo).toBe(2);
      const rows = await owner<{ split_no: number; status: string }>(
        'select split_no, status from public.bill_flight_batch_splits where batch_id = $1 order by split_no, bill_group_id', [s.shared.id]);
      expect(rows.map((x) => `${x.split_no}:${x.status}`)).toEqual(['1:superseded', '1:superseded', '2:active', '2:active']);

      const d = await one<{ documentId: string; rowVersion: number; contentSha256: string }>(ACC, SQL3.docDraft,
        [DEAL, 'invoice', JSON.stringify({ billGroupId: s.gA }), rid()]);
      await one(ACC, SQL3.docRelease, [d.documentId, d.rowVersion, d.contentSha256, rid()]);
      await refusedHint(ACC, SQL.save, [s.shared.id, JSON.stringify(lines), SPLIT_REASON, rid()], 'wrong_state', /released/, '55000');
    });
  });
});
