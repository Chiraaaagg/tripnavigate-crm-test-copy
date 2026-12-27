import { expect } from 'vitest';
import { type Actor, resetActor, type TestDb } from '../../helpers/db';
import { BILL_TO, PARTY } from '../../db/booking-form-support';
import { type Booked, CONTACT, DEAL, OWNER, TRIP, TRAVELLERS, rid } from '../../db/acc-support';
import type { acc3Helpers } from '../../db/acc3-support';

/**
 * Issues batch 6 (bills, implementer B): synthetic bookings priced per service
 * (model 2) for the bill suites.
 *
 * A model 2 version is a first package draft of the booking form (form rules 2,
 * booking_form_start) opened while the workflow switch service_prices is On
 * (20261221000200, contract D2). Its rows are saved with
 * public.booking_service_prices_save (20261221000220): every expected row
 * (authz.sp_expected) gets the unit selling price of its service as a markup
 * without a cost (owner Q1: no cost stored), and the discounts are one line
 * per service. The Deal total is then the rows less the discounts
 * (authz.sp_total, kept on booking_version_commercials by A's sync).
 *
 * The amounts are unmistakable synthetic values so a fence can search for them.
 * Every helper runs inside the caller's rolled-back owner transaction.
 */

export type Acc3 = ReturnType<typeof acc3Helpers>;

export type PricedItem = {
  type: 'hotel' | 'transfer' | 'activity' | 'flight';
  facts: unknown;
  /** Unit selling price in paise (per room booking for hotels and cars; per traveller otherwise). */
  unitPaise: string;
  /** One discount line on this service, in paise. */
  discountPaise?: string;
  budget?: string;
};

export type Model2Draft = { versionId: string; rowVersion: number; itemIds: string[]; deal: string; totalPaise: string };
export type Model2Booked = Booked & { totalPaise: string };

type RV = { rowVersion: number; contentHash: string };

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
export const SP_SAVE_SQL = 'select public.booking_service_prices_save($1, $2, $3::jsonb, $4::jsonb, $5) as r';

export function model2Helpers(h: Acc3, getDb: () => TestDb) {
  const { one, owner } = h;

  /** Owner SQL: service items, desk tasks and price per service On (both are On live; service_prices is the batch 6 switch). */
  async function servicePricesOn(on = true): Promise<void> {
    await resetActor(getDb());
    await owner('update public.workflow_settings set service_items_enabled = true, visa_passport_tasks_enabled = true, service_prices = $1 where id', [on]);
  }

  const versionRv = async (versionId: string) =>
    (await owner<{ v: number }>('select row_version as v from public.booking_versions where id = $1', [versionId]))[0]!.v;
  const total = async (versionId: string) =>
    (await owner<{ t: string | null }>('select authz.sp_total($1)::text as t', [versionId]))[0]!.t;
  const net = async (versionId: string, itemId: string) =>
    (await owner<{ n: string | null }>('select authz.sp_item_net($1, $2)::text as n', [versionId, itemId]))[0]!.n;
  const model = async (versionId: string) =>
    (await owner<{ m: number | null }>('select authz.sp_model($1) as m', [versionId]))[0]!.m;

  /**
   * Saves every expected row of `versionId` with the unit price of its service
   * (markup only, no cost) and the discount lines; returns the new row version.
   */
  async function savePrices(actor: Actor, versionId: string, itemIds: string[], items: PricedItem[], rowVersion?: number): Promise<number> {
    await resetActor(getDb());
    const expected = await owner<{ item_id: string; basis: string }>(
      'select service_item_id::text as item_id, basis from authz.sp_expected($1) order by item_no, basis', [versionId]);
    const unit = new Map(itemIds.map((id, i) => [id, items[i]!.unitPaise]));
    const lines = expected.map((e) => ({ itemId: e.item_id, basis: e.basis, costPaise: null, markupPaise: unit.get(e.item_id) ?? null }));
    const discounts = items.flatMap((it, i) => (it.discountPaise ? [{ itemId: itemIds[i]!, amountPaise: it.discountPaise }] : []));
    const r = await one<RV>(actor, SP_SAVE_SQL,
      [versionId, rowVersion ?? await versionRv(versionId), JSON.stringify(lines), JSON.stringify(discounts), rid()]);
    return r.rowVersion;
  }

  /**
   * A complete model 2 booking form draft on `deal`: the four TRAVELLERS on
   * every service, trip and party, contact and Bill To, prices per service,
   * a one-instalment plan equal to the Deal total, identity proofs and the
   * acceptance message.
   */
  async function draft2(items: PricedItem[], opts: { deal?: string; actor?: Actor; idProofs?: boolean } = {}): Promise<Model2Draft> {
    const actor = opts.actor ?? OWNER;
    const deal = opts.deal ?? DEAL;
    await servicePricesOn(true);
    const s = await one<{ versionId: string; rowVersion: number; formRules: number }>(actor, START_SQL, [deal]);
    expect(s.formRules).toBe(2);
    expect(await model(s.versionId), 'a first booking form draft while service_prices is On is model 2').toBe(2);
    let rv = (await h.saveTravellers(actor, deal, s.rowVersion, TRAVELLERS)).rowVersion;
    const itemIds: string[] = [];
    for (const it of items) {
      const saved = await one<RV & { itemId: string }>(actor, SERVICE_SQL, [s.versionId, rv, null, it.type, JSON.stringify(it.facts),
        it.budget ?? null,
        it.type === 'hotel' ? JSON.stringify({ kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null }) : null,
        [1, 2, 3, 4], rid()]);
      rv = saved.rowVersion;
      itemIds.push(saved.itemId);
    }
    rv = (await one<RV>(actor, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
      [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
    const billingRow = await owner<{ row_version: number }>('select row_version from public.customer_billing_profiles where deal_id = $1', [deal]);
    rv = (await one<RV>(actor, 'select public.booking_customer_save($1, $2, $3::jsonb, $4::jsonb, $5, $6) as r',
      [s.versionId, rv, JSON.stringify({ ...CONTACT, customerType: 'individual', market: 'india' }), JSON.stringify(BILL_TO),
        billingRow[0]?.row_version ?? 0, rid()])).rowVersion;
    rv = await savePrices(actor, s.versionId, itemIds, items, rv);
    const totalPaise = await total(s.versionId);
    expect(totalPaise, 'every row priced: the Deal total is the rows less the discounts').not.toBeNull();
    rv = (await h.savePlan(actor, s.versionId, rv, [{ seq: 1, label: 'Full payment', amountPaise: totalPaise, dueDate: '2026-11-01' }])).rowVersion;
    if (opts.idProofs ?? true) for (const seq of [1, 2, 3, 4]) await h.storeIdProof(actor, deal, seq);
    await h.storeEvidence(actor, s.versionId);
    return { versionId: s.versionId, rowVersion: rv, itemIds, deal, totalPaise: totalPaise! };
  }

  /** draft2, confirmed (asserts no readiness issue). */
  async function book2(items: PricedItem[], opts: { deal?: string; actor?: Actor; idProofs?: boolean } = {}): Promise<Model2Booked> {
    const d = await draft2(items, opts);
    const b = await h.confirmDraft({ versionId: d.versionId, rowVersion: d.rowVersion, itemIds: d.itemIds, deal: d.deal }, opts.actor ?? OWNER);
    return { ...b, totalPaise: d.totalPaise };
  }

  /** book2 and the real Accounts approval (billing verified), with the people of the Accounts suites. */
  async function approved2(items: PricedItem[], opts: { deal?: string } = {}): Promise<Model2Booked> {
    await h.people();
    const b = await book2(items, opts);
    await h.approveReal(b.versionId, b.deal);
    return b;
  }

  return { servicePricesOn, versionRv, total, net, model, savePrices, draft2, book2, approved2 };
}

/** Sum of decimal paise strings, exact (BigInt). */
export function sumPaise(values: Array<string | null | undefined>): string {
  return values.reduce((acc, v) => acc + BigInt(v ?? '0'), 0n).toString();
}
