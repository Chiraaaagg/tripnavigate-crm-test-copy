import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACCOUNTS, CHECKLIST_SQL, DEAL, FLIGHT, FLIGHT_FACTS, HOTEL, OWNER, PURCHASE, SALES_B, SELLING, TRANSFER, rid } from './b1-support';
import { b11Helpers } from './b11-support';

/**
 * Billing S1 (slice A): the Book now price box.
 * Migrations 20261215000220_bill_price_commands, 20261215000230_bill_groups_reads
 * and 20261215000240_bill_groups_readiness (billing plan 1.4, 1.7 and 3.1).
 *
 *   - Switch Off (accounts_settings.service_prices_enabled, branch not in
 *     bill_pilot_branch_ids): the commands refuse feature_off, the card says
 *     show false, readiness and the checklist are exactly today's.
 *   - Switch On: a package draft with a flight needs the flight's selling
 *     price (service_price_missing, checklist itemNos = the flight items);
 *     the package bill is the Deal total less the typed prices; more than the
 *     Deal total is prices_do_not_add_up; the draft then confirms.
 *   - The price save bumps row_version, is audited without amounts, refuses
 *     the package group, a bad amount, a stale row version and a confirmed
 *     booking.
 *   - Purchase, Flight and Visa never read or save prices; other Sales and
 *     Accounts cannot save them.
 *   - Flights as separate ticket bookings: one group per flight row.
 *   - Flight-only drafts need no typed price (owner answer 3 b).
 *   - A revision draft starts with the approved prices.
 *
 * The lead's migration 20261215000100 adds the two accounts_settings columns;
 * when this build does not have it yet, the tests add them inside the
 * rolled-back transaction. Every scenario runs in one rolled-back owner
 * transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = b11Helpers(() => db);
const { one, owner, refused, refusedWithHint, readiness, confirm, addItem } = h;

const SAVE = 'select public.bill_group_price_save($1, $2, $3, $4::bigint) as r';
const SPLIT = 'select public.bill_flights_separate_save($1, $2, $3) as r';
const CARD = 'select public.bill_prices_card($1) as r';
const RETURN = 'select public.accounts_review_return($1, $2, $3) as r';
const OPEN_REVISION = 'select public.booking_open_revision($1) as r';

type Item = { itemId: string; itemNo: number; serviceType: string; title: string | null; route: string | null; place: string | null;
  travellers: number | null; nights: number | null };
type Group = { ref: string; id: string | null; groupNo: number | null; kind: string; svcCode: string; typed: boolean;
  sellingPaise: string | null; ownPrice: boolean; totalPaise: string | null; items: Item[] };
type Card = { versionId: string; versionStatus: string; rowVersion: number; switchOn: boolean; flightOnly: boolean; show: boolean;
  showFlightChoice: boolean; canEdit: boolean; hasPackage: boolean; flightsSeparate: boolean; flightItemCount: number;
  sellingTotalPaise: string | null; typedSumPaise: string; packagePaise: string | null; leftToSplitPaise: string | null; state: string;
  groups: Group[] };
type Saved = { rowVersion: number; contentHash: string; card: Card };
type Checklist = { items: Array<{ code: string; blocking: boolean; owner: string; itemNos: number[] }>; canConfirm: boolean };

const FLIGHT_TWO = {
  ...FLIGHT_FACTS,
  segments: [
    { from: 'DEL', to: 'BOM', date: '2026-12-11' },
    { from: 'BOM', to: 'DEL', date: '2026-12-12' },
  ],
};

const card = (actor = OWNER) => one<Card | null>(actor, CARD, [DEAL]);
const checklist = () => one<Checklist>(OWNER, CHECKLIST_SQL, [DEAL]);
const save = (versionId: string, rowVersion: number, ref: string, paise: string | null, actor = OWNER) =>
  one<Saved>(actor, SAVE, [versionId, rowVersion, ref, paise]);
const issues = async (versionId: string) =>
  (await owner<{ issues: string[] }>('select authz.booking_issues($1) as issues', [versionId]))[0]!.issues;
const rowVersionOf = async (versionId: string) =>
  (await owner<{ row_version: number }>('select row_version from public.booking_versions where id = $1', [versionId]))[0]!.row_version;

/**
 * The two accounts_settings columns of the lead's 20261215000100 (added here
 * when absent) and DEAL's company row, switch Off. Runs first in a scenario:
 * ALTER TABLE before any write of the transaction.
 */
async function priceColumns(): Promise<void> {
  await owner('alter table public.accounts_settings add column if not exists service_prices_enabled boolean not null default false');
  await owner(`alter table public.accounts_settings add column if not exists bill_pilot_branch_ids uuid[] not null default '{}'::uuid[]`);
  await owner(
    `insert into public.accounts_settings (legal_entity_id) select legal_entity_id from public.deals where id = $1
     on conflict (legal_entity_id) do nothing`, [DEAL]);
}

/** The price box On (or Off) for DEAL's branch (owner SQL; the lead's admin command sets it in the product). */
async function pricesOn(on = true): Promise<void> {
  await owner(
    `update public.accounts_settings s
     set service_prices_enabled = $2, bill_pilot_branch_ids = case when $2 then array[d.branch_id] else '{}'::uuid[] end,
         row_version = s.row_version + 1
     from public.deals d where d.id = $1 and s.legal_entity_id = d.legal_entity_id`, [DEAL, on]);
}

/** A package draft on DEAL with the given items and the selling total, not ready (no B1.1 steps). */
async function draftWith(items: Array<[string, unknown]>) {
  const d = await h.draftWithTravellers(OWNER, DEAL);
  let rv = d.rowVersion;
  const itemIds: string[] = [];
  for (const [type, facts] of items) {
    const added = await addItem(OWNER, d.versionId, rv, type, facts);
    rv = added.rowVersion;
    itemIds.push(added.itemId);
  }
  rv = (await h.saveSelling(OWNER, d.versionId, rv)).rowVersion;
  return { versionId: d.versionId, rowVersion: rv, itemIds };
}

describe('switch Off: nothing changes', () => {
  it('commands refuse feature_off; the card says show false; readiness and the checklist are today\'s', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel', 'transfer', 'flight']);
      expect(await issues(ready.versionId)).toEqual([]);
      const c = (await card())!;
      expect(c).toMatchObject({ versionId: ready.versionId, switchOn: false, show: false, canEdit: false, hasPackage: true });
      expect(c.groups.map((g) => g.ref)).toEqual(['new:PKG', 'new:FLT']);
      await refused(OWNER, SAVE, [ready.versionId, ready.rowVersion, 'new:FLT', '2000000'], '55000', 'feature_off');
      await refused(OWNER, SPLIT, [ready.versionId, ready.rowVersion, false], '55000', 'feature_off');
      const list = await checklist();
      expect(list.items.map((i) => i.code)).not.toContain('service_price_missing');
      expect(list.canConfirm).toBe(true);
      expect(await owner('select 1 from public.deal_bill_groups where deal_id = $1', [DEAL])).toEqual([]);
      // Another branch in the pilot list is not this branch.
      await owner(
        `update public.accounts_settings s set service_prices_enabled = true, bill_pilot_branch_ids = array[gen_random_uuid()],
           row_version = s.row_version + 1
         from public.deals d where d.id = $1 and s.legal_entity_id = d.legal_entity_id`, [DEAL]);
      expect(await issues(ready.versionId)).toEqual([]);
      expect((await card())!.switchOn).toBe(false);
    });
  });
});

describe('switch On: typed prices on Book now', () => {
  it('a missing flight price blocks; a typed price completes the split; the draft confirms', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel', 'transfer', 'flight']);
      await pricesOn();

      expect(await issues(ready.versionId)).toEqual(['service_price_missing']);
      expect((await readiness(OWNER, ready.versionId)).issues).toEqual(['service_price_missing']);
      const list = await checklist();
      expect(list.items.find((i) => i.code === 'service_price_missing')).toEqual({ code: 'service_price_missing', blocking: true, owner: 'sales', itemNos: [3] });
      expect(list.canConfirm).toBe(false);

      const before = (await card())!;
      expect(before).toMatchObject({ switchOn: true, show: true, canEdit: true, hasPackage: true, flightOnly: false, flightsSeparate: false,
        flightItemCount: 1, sellingTotalPaise: SELLING, typedSumPaise: '0', packagePaise: null, state: 'service_price_missing' });
      expect(before.groups.map((g) => [g.ref, g.kind, g.typed, g.sellingPaise])).toEqual([['new:PKG', 'package', false, null], ['new:FLT', 'flight', true, null]]);
      expect(before.groups[1]!.items).toEqual([expect.objectContaining({ itemNo: 3, serviceType: 'flight', route: 'DEL – JDH, JDH – DEL', travellers: 4 })]);
      expect(before.groups[0]!.items.find((i) => i.serviceType === 'hotel')).toMatchObject({ nights: 3, place: 'Synthetic Hotel (fixture), Synthetic City' });
      // Reading wrote nothing.
      expect(await owner('select 1 from public.deal_bill_groups where deal_id = $1', [DEAL])).toEqual([]);

      const saved = await save(ready.versionId, ready.rowVersion, 'new:FLT', '2000000');
      expect(saved.rowVersion).toBe(ready.rowVersion + 1);
      expect(saved.card).toMatchObject({ state: 'complete', typedSumPaise: '2000000', packagePaise: '7876543', leftToSplitPaise: '7876543' });
      expect(saved.card.groups.map((g) => [g.groupNo, g.svcCode, g.totalPaise, g.ownPrice])).toEqual([[1, 'PKG', '7876543', false], [2, 'FLT', '2000000', true]]);
      expect(await issues(ready.versionId)).toEqual([]);

      // Audited, with no amount.
      const audits = await owner<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'booking.bill_price_saved' and target_id = $1`, [ready.versionId]);
      expect(audits).toHaveLength(1);
      expect(Object.keys(audits[0]!.details).sort()).toEqual(['billGroupId', 'cleared', 'dealId', 'groupNo', 'rowVersion', 'svcCode', 'versionId', 'versionNo']);
      expect(JSON.stringify(audits[0]!.details)).not.toMatch(/2000000|7876543|9876543/);

      // More than the Deal total.
      const fltId = saved.card.groups[1]!.id!;
      let s = await save(ready.versionId, saved.rowVersion, fltId, '9999999');
      expect(s.card).toMatchObject({ state: 'prices_do_not_add_up', packagePaise: null });
      expect(await issues(ready.versionId)).toEqual(['prices_do_not_add_up']);
      // Cleared.
      s = await save(ready.versionId, s.rowVersion, fltId, null);
      expect(s.card.state).toBe('service_price_missing');
      expect(await issues(ready.versionId)).toEqual(['service_price_missing']);
      // 0 is a price ("0 or more"): the package bill is the whole Deal total.
      s = await save(ready.versionId, s.rowVersion, fltId, '0');
      expect(s.card).toMatchObject({ state: 'complete', packagePaise: SELLING });
      s = await save(ready.versionId, s.rowVersion, fltId, '2000000');

      const r = await readiness(OWNER, ready.versionId);
      expect(r.issues).toEqual([]);
      await confirm(OWNER, ready.versionId, r.contentHash);
      const after = (await card())!;
      expect(after).toMatchObject({ versionStatus: 'confirmed', canEdit: false, state: 'complete' });
      expect(after.groups[1]).toMatchObject({ sellingPaise: '2000000', ownPrice: true });
      // After Accounts approve, a price changes only through a change request (a new draft).
      await refused(OWNER, SAVE, [ready.versionId, s.rowVersion, fltId, '2100000'], '55000', 'already_confirmed');
    });
  });

  it('refuses the package group, unknown groups, bad amounts and a stale row version', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const d = await draftWith([['hotel', HOTEL], ['transfer', TRANSFER], ['flight', FLIGHT_FACTS]]);
      await pricesOn();
      const first = await save(d.versionId, d.rowVersion, 'new:FLT', '2000000');
      const pkgId = first.card.groups.find((g) => g.kind === 'package')!.id!;
      const rv = first.rowVersion;
      for (const ref of [pkgId, 'new:PKG', rid(), 'new:HTL', 'garbage']) {
        await refusedWithHint(OWNER, SAVE, [d.versionId, rv, ref, '100000'], /^billGroupRef$/);
      }
      await refusedWithHint(OWNER, SAVE, [d.versionId, rv, 'new:FLT', '-1'], /^sellingPaise$/);
      await refusedWithHint(OWNER, SAVE, [d.versionId, rv, 'new:FLT', '100000000000'], /^sellingPaise$/);
      await refused(OWNER, SAVE, [d.versionId, rv - 1, 'new:FLT', '100000'], 'PT409', 'version_changed');
      expect(await rowVersionOf(d.versionId)).toBe(rv);
    });
  });

  it('Purchase, Flight and Visa never read or save prices; other Sales and Accounts cannot save them', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      await h.addFlight();
      const d = await draftWith([['hotel', HOTEL], ['transfer', TRANSFER], ['flight', FLIGHT_FACTS]]);
      await pricesOn();
      for (const actor of [PURCHASE, FLIGHT]) {
        await refused(actor, CARD, [DEAL], '42501', 'not_authorized');
        await refused(actor, SAVE, [d.versionId, d.rowVersion, 'new:FLT', '100000'], '42501', 'not_authorized');
        await refused(actor, SPLIT, [d.versionId, d.rowVersion, false], '42501', 'not_authorized');
      }
      for (const actor of [SALES_B, ACCOUNTS]) {
        await refused(actor, SAVE, [d.versionId, d.rowVersion, 'new:FLT', '100000'], '42501', 'not_authorized');
      }
      expect(await owner('select 1 from public.bill_group_prices where deal_id = $1', [DEAL])).toEqual([]);
    });
  });
});

describe('flights sold as separate ticket bookings, and flight-only Deals', () => {
  it('the tick box gives one bill per flight row; each needs its price', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const d = await draftWith([['hotel', HOTEL], ['transfer', TRANSFER], ['flight', FLIGHT_FACTS], ['flight', FLIGHT_TWO]]);
      await pricesOn();
      expect((await card())!).toMatchObject({ showFlightChoice: true, flightsSeparate: false, flightItemCount: 2 });
      expect((await card())!.groups.map((g) => g.ref)).toEqual(['new:PKG', 'new:FLT']);
      await refusedWithHint(OWNER, SPLIT, [d.versionId, d.rowVersion, null], /^flightsSeparate$/);

      const split = await one<Saved>(OWNER, SPLIT, [d.versionId, d.rowVersion, true]);
      expect(split.rowVersion).toBe(d.rowVersion + 1);
      expect(split.card.flightsSeparate).toBe(true);
      expect(split.card.groups.map((g) => [g.svcCode, g.typed, g.items.map((i) => i.itemNo)])).toEqual([
        ['PKG', false, [1, 2]], ['FLT', true, [3]], ['FLT', true, [4]],
      ]);
      const audits = await owner<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'booking.bill_flights_split_saved' and target_id = $1`, [d.versionId]);
      expect(audits.map((a) => a.details.separate)).toEqual([true]);

      let rv = split.rowVersion;
      const [, f1, f2] = split.card.groups;
      rv = (await save(d.versionId, rv, f1!.ref, '1500000')).rowVersion;
      expect(await issues(d.versionId)).toContain('service_price_missing');
      const done = await save(d.versionId, rv, f2!.ref, '1000000');
      expect(done.card).toMatchObject({ state: 'complete', typedSumPaise: '2500000', packagePaise: '7376543' });
      expect(await issues(d.versionId)).not.toContain('service_price_missing');

      // Back to one ticket booking: one FLT group again, its price not typed yet.
      const one1 = await one<Saved>(OWNER, SPLIT, [d.versionId, done.rowVersion, false]);
      expect(one1.card.groups.map((g) => [g.svcCode, g.items.length, g.sellingPaise])).toEqual([['PKG', 2, null], ['FLT', 2, null]]);
      expect(one1.card.state).toBe('service_price_missing');
    });
  });

  it('a flight-only draft needs no typed price; prices cannot be typed on it', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const d = await draftWith([['flight', FLIGHT_FACTS], ['flight', FLIGHT_TWO]]);
      await pricesOn();
      const split = await one<Saved>(OWNER, SPLIT, [d.versionId, d.rowVersion, true]);
      expect(split.card).toMatchObject({ flightOnly: true, show: false, showFlightChoice: true });
      expect(split.card.groups).toHaveLength(2);
      expect(await issues(d.versionId)).not.toContain('service_price_missing');
      expect((await owner<{ code: string | null }>('select authz.bill_price_issue($1) as code', [d.versionId]))[0]!.code).toBeNull();
      await refusedWithHint(OWNER, SAVE, [d.versionId, split.rowVersion, split.card.groups[0]!.ref, '100000'], /^billGroupRef$/);
    });
  });

  it('one flight row cannot be split', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const d = await draftWith([['hotel', HOTEL], ['flight', FLIGHT_FACTS]]);
      await pricesOn();
      await refusedWithHint(OWNER, SPLIT, [d.versionId, d.rowVersion, true], /^flightsSeparate$/);
      expect((await card())!.showFlightChoice).toBe(false);
    });
  });
});

describe('revisions', () => {
  it('a revision draft starts with the approved prices', async () => {
    await asOwner(db, async () => {
      await priceColumns();
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel', 'transfer', 'flight']);
      await pricesOn();
      await save(ready.versionId, ready.rowVersion, 'new:FLT', '2000000');
      const r = await readiness(OWNER, ready.versionId);
      await confirm(OWNER, ready.versionId, r.contentHash);
      await one(ACCOUNTS, RETURN, [ready.versionId, 'Synthetic return: flight price check', rid()]);
      const opened = await one<{ versionId: string; rowVersion: number }>(OWNER, OPEN_REVISION, [ready.versionId]);

      const c = (await card())!;
      expect(c).toMatchObject({ versionId: opened.versionId, versionStatus: 'draft', canEdit: true, state: 'complete' });
      expect(c.groups.find((g) => g.kind === 'flight')).toMatchObject({ sellingPaise: '2000000', ownPrice: false });
      expect(await issues(opened.versionId)).not.toContain('service_price_missing');

      const changed = await save(opened.versionId, opened.rowVersion, c.groups.find((g) => g.kind === 'flight')!.ref, '2100000');
      expect(changed.card.groups.find((g) => g.kind === 'flight')).toMatchObject({ sellingPaise: '2100000', ownPrice: true });
      // The approved version keeps its own price.
      const [kept] = await owner<{ p: string }>(
        `select p.selling_paise::text as p from public.bill_group_prices p where p.booking_version_id = $1`, [ready.versionId]);
      expect(kept!.p).toBe('2000000');
    });
  });
});
