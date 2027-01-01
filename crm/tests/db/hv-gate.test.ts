import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACC, DEAL, HOTEL_ITEM, MANAGER, OWNER, SELLING } from './acc-support';
import { acc3Helpers } from './acc3-support';

/**
 * Hotel voucher sent by Sales (issues batch 6, item 25): the payment gate
 * authz.hv_gate (20261221000300, contract 3 D11 and 6.8).
 *
 *   null (the voucher may be sent) only when the Deal is approved by Accounts
 *   with no newer version waiting, not cancelled, no payment waiting for a
 *   check, no cheque still to clear and nothing left to pay. Otherwise, in
 *   this order: not_approved, cancelled, payment_to_check, cheque_not_cleared,
 *   balance_due. The read deal_hotel_vouchers shows the same code; the codes
 *   never carry an amount.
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

const h = acc3Helpers(() => db);
const { one, owner } = h;

const gate = async (deal: string = DEAL) => {
  await resetActor(db);
  return (await owner<{ g: string | null }>('select authz.hv_gate($1) as g', [deal]))[0]!.g;
};
const readGate = async () => (await one<{ gate: string | null } | null>(OWNER, 'select public.deal_hotel_vouchers($1) as r', [DEAL]))?.gate;

describe('the gate, code by code', () => {
  it('not_approved: confirmed but not yet approved by Accounts', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.book([HOTEL_ITEM]);
      expect(await gate()).toBe('not_approved');
      expect(await readGate()).toBe('not_approved');
    });
  });

  it('balance_due: approved with nothing paid; open (null) once fully paid and verified', async () => {
    await asOwner(db, async () => {
      await h.approvedBooking();
      expect(await gate()).toBe('balance_due');
      await h.receipt(DEAL, '1000000');
      expect(await gate()).toBe('balance_due');
      await h.receipt(DEAL, String(BigInt(SELLING) - 1000000n));
      expect(await gate()).toBeNull();
      expect(await readGate()).toBeNull();
    });
  });

  it('payment_to_check: a receipt recorded but not verified, even with a balance (checked before balance_due)', async () => {
    await asOwner(db, async () => {
      await h.approvedBooking();
      await h.fin.record(ACC, DEAL, await h.fin.bankFields({ amountPaise: '1000000' }));
      expect(await gate()).toBe('payment_to_check');
    });
  });

  it('cheque_not_cleared: a cheque recorded and not cleared', async () => {
    await asOwner(db, async () => {
      await h.approvedBooking();
      await h.receipt(DEAL, SELLING);
      expect(await gate()).toBeNull();
      await h.fin.record(ACC, DEAL, await h.fin.chequeFields({ amountPaise: '100000' }));
      expect(await gate()).toBe('cheque_not_cleared');
    });
  });

  it('cancelled: an approved cancellation closes the gate (before any payment code)', async () => {
    await asOwner(db, async () => {
      await h.approvedBooking();
      await h.refundsOn();
      await h.cancelApproved(DEAL);
      expect(await gate()).toBe('cancelled');
    });
  });
});

describe('codes only', () => {
  it('the read carries the code and no amount; the gate helper is not callable by any API role', async () => {
    await asOwner(db, async () => {
      await h.approvedBooking();
      const read = await one<Record<string, unknown>>(MANAGER, 'select public.deal_hotel_vouchers($1) as r', [DEAL]);
      expect(read).toMatchObject({ gate: 'balance_due' });
      h.expectNoAmountIn(read, [SELLING], 'deal_hotel_vouchers');
      expect(JSON.stringify(read)).not.toMatch(/Paise/);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect(await h.canExecute(role, 'authz.hv_gate(uuid)')).toBe(false);
        expect(await h.canExecute(role, 'authz.hv_can_send(uuid)')).toBe(false);
      }
    });
  });
});
