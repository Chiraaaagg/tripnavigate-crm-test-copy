import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ACC2, ANON, FLIGHT, MANAGER, OWNER, PURCHASE, VISA, rid } from './acc-support';
import { type BankCard, PA, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000320_pa_bank_details: supplier
 * bank details typed by Purchase or Accounts and checked by Accounts or the
 * Manager, never by the person who typed them (contract 6.5).
 *
 *   - The gate is open while approval is effective, or while an approval-flow
 *     request for the supplier is pending or approved; otherwise, with
 *     payments_tracking On, feature_off.
 *   - A flight-only supplier is refused here (Flight keeps its own command).
 *   - supplier_bank_card: Accounts sees the full number, Purchase and the
 *     Manager the last 4 digits; Flight-only, Visa-only and Sales-only get null.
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

const h = paHelpers(() => db);
const { one, refused } = h;

describe('typing and checking', () => {
  it('Purchase types, Accounts checks; the typist cannot check; audit rows without bank values', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      const { supplierId, revisionNo } = await h.uncheckedSupplier();
      await refused(PURCHASE, PA.checkBank, [supplierId, revisionNo], 'not_authorized', '42501');
      expect(await one(ACC, PA.checkBank, [supplierId, revisionNo])).toMatchObject({ revisionNo, status: 'approved', outcome: 'created' });
      const audits = [...await h.audits('supplier.beneficiary_recorded'), ...await h.audits('supplier.beneficiary_approved')];
      expect(audits.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(audits)).not.toMatch(/000055556666|SYNB0000001|Synthetic Lodge/);
    });
  });

  it('Accounts types, the other Accounts person checks; the typist cannot', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      await h.approvalOn();
      const { supplierId } = await h.uncheckedSupplier();
      const typed = await h.typeBank(supplierId, ACC, '000099990000');
      expect(typed).toMatchObject({ revisionNo: 2, created: true });
      await refused(ACC, PA.checkBank, [supplierId, 2], 'not_authorized', '42501');
      expect(await one(ACC2, PA.checkBank, [supplierId, 2])).toMatchObject({ status: 'approved' });
    });
  });

  it('the Manager can check', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      const { supplierId, revisionNo } = await h.uncheckedSupplier();
      expect(await one(MANAGER, PA.checkBank, [supplierId, revisionNo])).toMatchObject({ status: 'approved' });
      await refused(OWNER, PA.checkBank, [supplierId, revisionNo], 'not_authorized', '42501');
    });
  });

  it('a flight-only supplier is refused here', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      const supplierId = await h.flightSupplier();
      await h.approvalOn();
      for (const actor of [PURCHASE, ACC]) await refused(actor, PA.addBank, [supplierId, rid(), JSON.stringify({ accountHolder: 'Synthetic Air',
        bankName: 'Synthetic Bank', ifsc: 'SYNB0000001', accountNumber: '000012121212' })], 'not_authorized', '42501');
      expect(await one(ACC, PA.bankCard, [supplierId])).toBeNull();
    });
  });
});

describe('the gate', () => {
  it('closed with tracking On, approval Off and no live request (feature_off); open while a live request exists', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await h.flowTask();
      await h.switches({ approval: false });
      await refused(PURCHASE, PA.addBank, [supplierId, rid(), JSON.stringify({ accountHolder: 'Synthetic Stays', bankName: 'Synthetic Bank',
        ifsc: 'SYNB0000001', accountNumber: '000077778888' })], 'feature_off', '55000');
      expect((await one<BankCard>(ACC, PA.bankCard, [supplierId]))!.open).toBe(false);
      await h.switches({ approval: true });
      const a = await h.ask(task, 2_000_000);
      await h.switches({ approval: false });
      expect((await one<BankCard>(ACC, PA.bankCard, [supplierId]))!.open).toBe(true);
      const typed = await h.typeBank(supplierId);
      expect(typed.revisionNo).toBe(2);
      expect(await one(ACC, PA.checkBank, [supplierId, 2])).toMatchObject({ status: 'approved' });
      await one(PURCHASE, PA.cancel, [a.id, await h.rv(a.id), rid()]);
      await refused(PURCHASE, PA.addBank, [supplierId, rid(), JSON.stringify({ accountHolder: 'Synthetic Stays', bankName: 'Synthetic Bank',
        ifsc: 'SYNB0000001', accountNumber: '000077779999' })], 'feature_off', '55000');
    });
  });
});

describe('supplier_bank_card', () => {
  it('Accounts sees the full number, Purchase and the Manager the last 4; Flight-only, Visa-only and Sales-only get null', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      const { task, supplierId } = await h.flowTask();
      await h.approved(task, 2_000_000);
      const acc = await one<BankCard>(ACC, PA.bankCard, [supplierId]);
      expect(acc).toMatchObject({ open: true, state: 'checked', revisionNo: 1, accountLast4: '2222', accountNumber: '000011112222',
        ifsc: 'SYNB0000001', waitingPayments: 1, can: { add: true, check: false } });
      for (const actor of [PURCHASE, MANAGER]) {
        const card = await one<BankCard>(actor, PA.bankCard, [supplierId]);
        expect(card).toMatchObject({ state: 'checked', accountLast4: '2222', accountNumber: null });
        expect(JSON.stringify(card)).not.toContain('000011112222');
      }
      expect((await one<BankCard>(PURCHASE, PA.bankCard, [supplierId]))!.waitingPayments).toBeNull();
      expect((await one<BankCard>(MANAGER, PA.bankCard, [supplierId]))!.waitingPayments).toBe(1);
      for (const actor of [FLIGHT, VISA, OWNER]) expect(await one(actor, PA.bankCard, [supplierId]), actor.userId ?? 'anon').toBeNull();
      // Contract section 5: every new public read is granted to authenticated only, so a call with no session is refused.
      expect(await h.attempt(ANON, PA.bankCard, [supplierId])).toMatchObject({ ok: false, code: '42501' });
      // A newer revision: to check; the typist may not check it.
      await h.typeBank(supplierId);
      expect(await one<BankCard>(PURCHASE, PA.bankCard, [supplierId])).toMatchObject({ state: 'to_check', revisionNo: 2, accountLast4: '8888',
        can: { check: false } });
      expect(await one<BankCard>(ACC, PA.bankCard, [supplierId])).toMatchObject({ state: 'to_check', can: { check: true } });
    });
  });
});
