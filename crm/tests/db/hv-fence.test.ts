import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACC, DEAL, MANAGER, OWNER, PURCHASE, SALES_B, SELLING, SUPER, rid } from './acc-support';
import { FLIGHT_J, VISA_J2 } from './acc2c-support';
import { SQL3, acc3Helpers } from './acc3-support';
import { allKeys } from './b1-support';

/**
 * Hotel voucher sent by Sales (issues batch 6, item 25): who may read and send
 * (20261221000300, contract 6.8 and 13.5).
 *
 *   - read: the Sales owner, the branch Manager (canSend true) and Accounts
 *     of the company (canSend false); null for everyone else;
 *   - send: only hv_can_send (never Accounts, Purchase, Flight, Visa, Super
 *     Admin or another Sales person); refused before any input check;
 *   - the read has no amount key and none of the booking's amounts;
 *   - voucher file download (integration, 17 December 2026): the Sales
 *     owner and branch Manager may open a ready voucher (audited); everyone
 *     else, or with the switch Off, gets not_found;
 *   - grants: authenticated only; the authz helpers are not callable.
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
const { one, owner, refused } = h;

const READ_SQL = 'select public.deal_hotel_vouchers($1) as r';
const SEND_SQL = 'select public.deal_hotel_voucher_send($1, $2::uuid[], $3) as r';
const OUTSIDERS: Array<[string, Actor]> = [['Purchase', PURCHASE], ['Flight', FLIGHT_J], ['Visa desk', VISA_J2], ['Super Admin', SUPER],
  ['other Sales', SALES_B]];

async function readyVoucher(): Promise<string> {
  const b = await h.approvedBooking();
  // A live (imported) Deal: messages to a synthetic Deal are skipped (test_deal), never queued. Its Purchase steps
  // and the voucher upload then need live supplier confirmation On (authz.procurement_gate_issue: procurement_disabled).
  await h.liveDeal();
  await resetActor(db);
  await owner('update public.procurement_settings set live_supplier_confirmation_enabled = true where id');
  await h.messagesOn();
  await resetActor(db);
  await owner('update public.workflow_settings set sales_sends_voucher = true where id');
  const task = h.taskOf(b, 'hotel');
  await h.supplierConfirmed(task);
  const ev = await one<{ evidenceId: string; objectPath: string }>(PURCHASE, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
    [task, 'customer_voucher', 'voucher.pdf', 'application/pdf', 2048, 'c'.repeat(64)]);
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('purchase-evidence', $1, jsonb_build_object('size', 2048::bigint))`,
    [ev.objectPath]);
  await one(PURCHASE, 'select public.purchase_evidence_finish($1, true) as r', [ev.evidenceId]);
  await one(PURCHASE, SQL3.voucherReady, [ev.evidenceId, rid()]);
  await h.receipt(DEAL, SELLING);
  return ev.evidenceId;
}

describe('who reads, who sends', () => {
  it('Sales owner and branch Manager: canSend; Accounts: read only; everyone else: null and not_authorized', async () => {
    await asOwner(db, async () => {
      const ev = await readyVoucher();
      expect(await one(OWNER, READ_SQL, [DEAL])).toMatchObject({ canSend: true, gate: null });
      expect(await one(MANAGER, READ_SQL, [DEAL])).toMatchObject({ canSend: true });
      expect(await one(ACC, READ_SQL, [DEAL])).toMatchObject({ canSend: false });
      await refused(ACC, SEND_SQL, [DEAL, [ev], rid()], 'not_authorized', '42501');
      for (const [name, actor] of OUTSIDERS) {
        expect(await one(actor, READ_SQL, [DEAL]), name).toBeNull();
        await refused(actor, SEND_SQL, [DEAL, [ev], rid()], 'not_authorized', '42501');
        // Refused before the input checks: no hint about the request shape leaks.
        await refused(actor, SEND_SQL, [DEAL, [], null], 'not_authorized', '42501');
      }
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      await refused(OWNER, SEND_SQL, [rid(), [ev], rid()], 'not_authorized', '42501');
    });
  });
});

const DOWNLOAD_SQL = 'select public.deal_hotel_voucher_authorize_download($1) as r';

describe('voucher file download (integration)', () => {
  it('Sales owner and branch Manager open the ready file, audited; Accounts and outsiders get not_found; switch Off: not_found', async () => {
    await asOwner(db, async () => {
      const ev = await readyVoucher();
      const file = await one<{ objectPath: string; fileName: string; mime: string }>(OWNER, DOWNLOAD_SQL, [ev]);
      expect(file).toMatchObject({ fileName: 'voucher.pdf', mime: 'application/pdf' });
      expect(file.objectPath.length).toBeGreaterThan(0);
      await one(MANAGER, DOWNLOAD_SQL, [ev]);
      const opened = await h.audits('messages.voucher_file_opened');
      expect(opened.length).toBe(2);
      expect(opened.every((a) => (a.details as { evidenceId?: string }).evidenceId === ev)).toBe(true);
      for (const [, actor] of [['Accounts', ACC] as [string, Actor], ...OUTSIDERS]) await refused(actor, DOWNLOAD_SQL, [ev], 'not_found', 'P0002');
      await refused(OWNER, DOWNLOAD_SQL, [rid()], 'not_found', 'P0002');
      await resetActor(db);
      await owner('update public.workflow_settings set sales_sends_voucher = false where id');
      await refused(OWNER, DOWNLOAD_SQL, [ev], 'not_found', 'P0002');
      expect((await h.audits('messages.voucher_file_opened')).length).toBe(2);
    });
  });
});

describe('no amount', () => {
  it('the read has no amount key and none of the booking amounts', async () => {
    await asOwner(db, async () => {
      await readyVoucher();
      for (const actor of [OWNER, MANAGER, ACC]) {
        const read = await one<unknown>(actor, READ_SQL, [DEAL]);
        expect([...allKeys(read)].filter((k) => /paise|amount|balance|total/i.test(k))).toEqual([]);
        h.expectNoAmountIn(read, [SELLING], 'deal_hotel_vouchers');
      }
    });
  });
});

describe('grants', () => {
  it('authenticated may execute the read and the send; anon and service_role may not; the helpers have no grant', async () => {
    await asOwner(db, async () => {
      for (const sig of ['public.deal_hotel_vouchers(uuid)', 'public.deal_hotel_voucher_send(uuid,uuid[],uuid)',
        'public.task_vouchers_held_for_sales(uuid)', 'public.deal_hotel_voucher_authorize_download(uuid)']) {
        expect(await h.canExecute('authenticated', sig), sig).toBe(true);
        expect(await h.canExecute('anon', sig), sig).toBe(false);
        expect(await h.canExecute('service_role', sig), sig).toBe(false);
      }
      for (const sig of ['authz.hv_can_send(uuid)', 'authz.hv_gate(uuid)', 'authz.hv_held_for_sales(uuid)']) {
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await h.canExecute(role, sig), `${role} ${sig}`).toBe(false);
      }
    });
  });
});
