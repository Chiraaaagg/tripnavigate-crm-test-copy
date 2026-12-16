import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, DEAL, MANAGER, OWNER, PURCHASE, SQL, containsToken, rid, today } from './acc-support';
import { ACCOUNT_NUMBER, IFSC, PA, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000400: the rows of the Accounts
 * download (CSV built by the app) (contract 6.7; owner answer: CSV).
 *
 *   - Rows only for approved requests whose supplier's newest bank details
 *     are checked; heldBack counts the others.
 *   - One audit row finance.supplier_payments_exported per company with the
 *     count and heldBack only (no bank value, amount or reference).
 *   - Only Accounts.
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

type ExportRow = { refNo: string; dealReference: string; supplierName: string; accountHolder: string; bankName: string; accountNumber: string;
  ifsc: string; amountPaise: string; dueDate: string | null; purpose: string };
type Export = { exportedAt: string; rows: ExportRow[]; heldBack: number };
type ToPay = { rows: Array<Record<string, unknown> & { id: string; canPay: boolean; blockedReason: string | null; bank: unknown }>;
  counts: { toPay: number; bankToCheck: number } };

describe('download rows', () => {
  it('rows only for checked suppliers; heldBack counts the others; audit with counts only', async () => {
    await asOwner(db, async () => {
      const d = await h.flowDeal({ hotels: 2 });
      await h.readyTask(d.hotels[0]!);
      const ok1 = await h.approved(d.hotels[0]!, 2_000_000);
      await h.ask(d.hotels[0]!, 1_000_000); // pending: not exported
      const unchecked = await h.uncheckedSupplier();
      await h.readyTask(d.hotels[1]!, { supplierId: unchecked.supplierId });
      const held = await h.approved(d.hotels[1]!, 1_000_000);

      const out = await one<Export>(ACC, PA.exportRows, [rid()]);
      expect(out.rows.map((r) => r.refNo)).toEqual([ok1.refNo]);
      expect(out.heldBack).toBe(1);
      expect(out.rows[0]).toMatchObject({ accountNumber: ACCOUNT_NUMBER, ifsc: IFSC, amountPaise: '2000000', dueDate: null });
      expect(out.rows[0]!.purpose).toMatch(/^Deposit for /);
      expect(JSON.stringify(out)).not.toContain(held.refNo);

      const audits = await h.audits('finance.supplier_payments_exported');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ target_type: 'legal_entity', target_id: await h.entityId(), details: { count: 1, heldBack: 1 } });
      expect(Object.keys(audits[0]!.details).sort()).toEqual(['count', 'heldBack']);
      const text = JSON.stringify(audits);
      for (const v of [ACCOUNT_NUMBER, IFSC, '2000000', ok1.refNo]) expect(containsToken(text, v), v).toBe(false);

      // Checking the bank details releases the held row.
      await one(ACC, PA.checkBank, [unchecked.supplierId, unchecked.revisionNo]);
      const again = await one<Export>(ACC, PA.exportRows, [rid()]);
      expect(again.rows.map((r) => r.refNo).sort()).toEqual([ok1.refNo, held.refNo].sort());
      expect(again.heldBack).toBe(0);
    });
  });

  it('nothing to export: no rows, heldBack 0, no audit row', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      expect(await one<Export>(ACC, PA.exportRows, [rid()])).toMatchObject({ rows: [], heldBack: 0 });
      expect(await h.audits('finance.supplier_payments_exported')).toHaveLength(0);
    });
  });

  it('only Accounts; a missing request id is refused', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      for (const actor of [PURCHASE, MANAGER, OWNER]) await refused(actor, PA.exportRows, [rid()], 'not_authorized', '42501');
      await refused(ACC, PA.exportRows, [null], 'invalid_input', '22023');
    });
  });
});

describe('a request that cannot be paid now (review fix: the checks of the pay command)', () => {
  it('after a trip cancellation: To pay says trip_cancelled with no bank values; the download leaves it out and counts it held back', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const before = await one<ToPay>(ACC, PA.toPay);
      expect(before.rows.find((r) => r.id === a.id)).toMatchObject({ canPay: true, blockedReason: null });

      await one(MANAGER, SQL.cancelOpen, [DEAL, 'Synthetic: the customer cancelled the trip', rid()]);
      const after = await one<ToPay>(ACC, PA.toPay);
      const row = after.rows.find((r) => r.id === a.id)!;
      expect(row).toMatchObject({ canPay: false, blockedReason: 'trip_cancelled', bank: null });
      expect(JSON.stringify(row)).not.toContain(ACCOUNT_NUMBER);

      const out = await one<Export>(ACC, PA.exportRows, [rid()]);
      expect(out.rows).toEqual([]);
      expect(out.heldBack).toBe(1);
      expect(JSON.stringify(out)).not.toContain(ACCOUNT_NUMBER);
      const audits = await h.audits('finance.supplier_payments_exported');
      expect(audits[0]).toMatchObject({ details: { count: 0, heldBack: 1 } });

      // The pay command refuses it the same way.
      await refused(ACC, PA.pay, [a.id, await h.rv(a.id), JSON.stringify({ paidOn: today(), paymentMode: 'bank_transfer', reference: 'SYN-BLOCKED-1' }), rid()],
        'trip_cancelled', '55000');
    });
  });
});
