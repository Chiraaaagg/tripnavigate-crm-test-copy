import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { DEAL, FLIGHT, FLIGHT_ITEM, HOTEL_ITEM, MANAGER, PURCHASE, accHelpers, rid, today } from './acc-support';

/**
 * Declutter DC3 (DB-P), migration 20261214000340_dc_flight_done_payment_rule
 * and the Flight side of 20261214000310/0320. Owner answer 10: one recorded
 * payment for the Deal's flights is enough to mark the flight done.
 *
 *   - Switch Off: authz.flight_money_issues answers exactly as before.
 *   - Switch On: payment_missing (and payment_returned) are not raised while
 *     the Deal has a payment made for its flights that is not cancelled;
 *     cancelling it brings the issue back; earlier paid states still count.
 *   - The Flight holder records against a ticket batch of the Deal; any flight
 *     task of the Deal reads the Deal's flight payments; the agreed figure is
 *     the Deal's approved flight budget.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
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

const RECORD = 'select public.supplier_payment_made_record($1, $2::jsonb, $3) as r';
const VOID = 'select public.supplier_payment_made_void($1, $2, $3, $4) as r';
const FOR_TASK = 'select public.supplier_payments_made_for_task($1) as r';
const issues = async () => (await owner<{ i: string[] }>('select authz.flight_money_issues($1) as i', [DEAL]))[0]!.i;

async function switchOn(on = true): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set payments_tracking = $1 where id', [on]);
}

/** Hotel + flight Deal; Flight confirmed one ticket batch with a supplier cost (switch Off while setting up). */
async function ticketed() {
  await h.book([HOTEL_ITEM, FLIGHT_ITEM]);
  const batch = await h.flightBatch(DEAL, [1]);
  return batch;
}

describe('flight_money_issues', () => {
  it('Off: unchanged; On: one payment made clears payment_missing; cancelling it brings it back', async () => {
    await asOwner(db, async () => {
      const batch = await ticketed();
      const before = await issues();
      expect(before).toContain('payment_missing');
      await switchOn();
      expect(await issues(), 'no payment made yet').toEqual(before);

      const saved = await one<{ id: string }>(FLIGHT, RECORD, [batch.flightTask, JSON.stringify({ supplierId: batch.supplierId,
        amountPaise: '500000', paidOn: today(), paymentMode: 'card', reference: 'SYN-CARD-9', flightBatchId: batch.batchId }), rid()]);
      const after = await issues();
      expect(after).not.toContain('payment_missing');
      expect(after).toEqual(before.filter((i) => i !== 'payment_missing'));

      await switchOn(false);
      expect(await issues(), 'switch Off: exactly as before').toEqual(before);
      await switchOn();
      await one(MANAGER, VOID, [saved.id, 1, 'Entered against the wrong Deal', rid()]);
      expect(await issues(), 'a cancelled entry does not count').toEqual(before);
    });
  });

  it('the body is the newest source plus the two marked conditions', async () => {
    const src = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261205000770_removed_flight_visa_work.sql'), 'utf8')
      .split('\n');
    const start = src.findIndex((l) => l.startsWith('create or replace function authz.flight_money_issues('));
    expect(start + 1).toBe(96);
    const [row] = await db.query<{ src: string; secdef: boolean; config: string[] | null }>(
      `select prosrc as src, prosecdef as secdef, proconfig as config from pg_proc where oid = 'authz.flight_money_issues(uuid)'::regprocedure`);
    expect(row).toMatchObject({ secdef: true, config: ['search_path=""'] });
    expect(row!.src.match(/DC \(20261214000340\)/g)).toHaveLength(2);
    expect(row!.src.match(/authz\.dc_switch_on\('payments_tracking'\)/g)).toHaveLength(2);
    const added = /\n {14}-- DC \(20261214000340\)[^\n]*\n {14}and not \(authz\.dc_switch_on\('payments_tracking'\) and exists \(select 1 from public\.supplier_payments_made m\n {23}where m\.deal_id = p_deal and m\.department = 'flight' and m\.voided_at is null\)\)/g;
    const end = src.findIndex((l, i) => i > start && l === '$$;');
    const original = src.slice(start, end + 1).join('\n');
    expect(row!.src.replace(added, '')).toBe(original.slice(original.indexOf('$$') + 2, original.lastIndexOf('$$')));
  });
});

describe('Flight payments made', () => {
  it('recorded against a batch of the Deal; the card covers the Deal and shows the approved budget', async () => {
    await asOwner(db, async () => {
      const batch = await ticketed();
      await switchOn();
      await refusedHint(FLIGHT, RECORD, [batch.flightTask, JSON.stringify({ payeeName: 'Synthetic Air', amountPaise: '500000', paidOn: today(),
        paymentMode: 'upi', reference: 'SYN-UPI-1', flightBatchId: crypto.randomUUID() }), rid()], 'invalid_input', /^flightBatchId$/, '22023');
      await one(FLIGHT, RECORD, [batch.flightTask, JSON.stringify({ supplierId: batch.supplierId, amountPaise: '500000', paidOn: today(),
        paymentMode: 'upi', reference: 'SYN-UPI-1', flightBatchId: batch.batchId }), rid()]);
      const card = await one<{ agreedPaise: string | null; paidPaise: string; payments: Array<{ flightBatchId: string | null }> }>(FLIGHT, FOR_TASK,
        [batch.flightTask]);
      const [budget] = await owner<{ b: string | null }>('select authz.flight_deal_budget($1)::text as b', [DEAL]);
      expect(card).toMatchObject({ agreedPaise: budget!.b, paidPaise: '500000' });
      expect(card.payments).toMatchObject([{ flightBatchId: batch.batchId }]);
      await refused(PURCHASE, FOR_TASK, [batch.flightTask], 'not_authorized', '42501');
    });
  });
});
