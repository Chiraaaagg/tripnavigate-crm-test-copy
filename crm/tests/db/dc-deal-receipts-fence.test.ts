import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ACC2, ANON, DEAL, DEAL2, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, SALES_B, accHelpers, dayFrom } from './acc-support';

/**
 * Declutter DC0 (DB-L), migration 20261214000250_dc_deal_receipts_read:
 * public.deal_checked_receipts(deal) for the Sales Money tab.
 *
 *   - Receipts Accounts has checked only (verified, or cleared cheques),
 *     newest first; amounts in paise as text; no proof file ids, payer details
 *     or references.
 *   - Readers of the Deal's selling total only (the Sales owner, Accounts);
 *     anyone holding Purchase, Flight or Visa in the company is refused (the
 *     money fence), as are other Sales, an unknown Deal and anonymous calls.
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
const { one, owner, refused } = h;

const SQL = 'select public.deal_checked_receipts($1) as r';
type Row = { id: string; receiptNo: string; amountPaise: string; mode: string; receivedOn: string; status: string };
const KEYS = ['amountPaise', 'id', 'mode', 'receiptNo', 'receivedOn', 'status'];

/** A confirmed, approved hotel booking on DEAL with two verified receipts and one only recorded. */
async function withReceipts() {
  await h.addAcc2();
  const b = await h.book([HOTEL_ITEM]);
  await h.approve(b.versionId);
  const older = await h.receipt(DEAL, '1000000', { receivedOn: dayFrom(-2) });
  const newer = await h.receipt(DEAL, '2000000');
  const pending = await h.fin.record(ACC, DEAL, await h.fin.bankFields({ amountPaise: '300000' }));
  return { older: older.id as string, newer: newer.id as string, pending: pending.id as string };
}

describe('deal_checked_receipts: rows', () => {
  it('checked receipts only, newest first, paise as text, the six keys and nothing else', async () => {
    await asOwner(db, async () => {
      const r = await withReceipts();
      const [statuses] = await owner<{ s: Record<string, string> }>(
        `select jsonb_object_agg(id::text, status) as s from public.customer_receipts where deal_id = $1`, [DEAL]);
      expect(statuses!.s[r.pending]).toBe('recorded');
      for (const actor of [OWNER, ACC]) {
        const rows = await one<Row[]>(actor, SQL, [DEAL]);
        expect(rows.map((x) => x.id)).toEqual([r.newer, r.older]);
        expect(rows.map((x) => [x.amountPaise, x.mode, x.status])).toEqual([['2000000', 'bank_transfer', 'verified'], ['1000000', 'bank_transfer', 'verified']]);
        expect(rows[1]!.receivedOn).toBe(dayFrom(-2));
        for (const row of rows) {
          expect(Object.keys(row).sort()).toEqual(KEYS);
          expect(row.receiptNo).toMatch(/^R-[0-9]{4}-[0-9]{2}-[0-9]{6,}$/);
        }
        expect(JSON.stringify(rows)).not.toMatch(/evidence|proof|payer|reference|pan|mobile/i);
      }
    });
  });

  it('a Deal without checked receipts answers an empty list', async () => {
    await asOwner(db, async () => {
      expect(await one<Row[]>(ACC, SQL, [DEAL2])).toEqual([]);
      expect(await one<Row[]>(OWNER, SQL, [DEAL])).toEqual([]);
    });
  });
});

describe('deal_checked_receipts: the money fence', () => {
  it('Purchase, other Sales, unknown Deals, anonymous and the service role are refused', async () => {
    await asOwner(db, async () => {
      await withReceipts();
      await refused(PURCHASE, SQL, [DEAL], 'not_authorized', '42501');
      await refused(SALES_B, SQL, [DEAL], 'not_authorized', '42501');
      await refused(ACC, SQL, [crypto.randomUUID()], 'not_authorized', '42501');
      await refused(ACC, SQL, [null], 'not_authorized', '42501');
      await expect(h.attempt(ANON, SQL, [DEAL])).resolves.toMatchObject({ ok: false, code: '42501' });
      await expect(h.attempt({ userId: null, role: 'service_role' }, SQL, [DEAL])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });

  it('Accounts who also holds Visa, and the Sales owner once given Flight, are refused', async () => {
    await asOwner(db, async () => {
      await withReceipts();
      // ACC2 is Visa Jodhpur with Accounts added: a desk role in the company.
      await refused(ACC2, SQL, [DEAL], 'not_authorized', '42501');
      expect((await one<Row[]>(OWNER, SQL, [DEAL])).length).toBe(2);
      await h.addRole(U.salesDelhiA, 'flight');
      await refused(OWNER, SQL, [DEAL], 'not_authorized', '42501');
    });
  });

  it('a branch Manager without a commercial grant is refused like any reader without the selling total', async () => {
    await asOwner(db, async () => {
      await withReceipts();
      const [can] = await owner<{ c: boolean }>(
        `select set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true) is not null
                and authz.can_read_deal_commercial($2) as c`, [U.managerDelhi, DEAL]);
      const res = await h.attempt<Row[]>(MANAGER, SQL, [DEAL]);
      if (can!.c) expect(res).toMatchObject({ ok: true });
      else expect(res).toMatchObject({ ok: false, error: 'not_authorized', code: '42501' });
    });
  });

  it('is security definer with an empty search_path, executable by authenticated only', async () => {
    const [f] = await db.query<{ secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.prosecdef as secdef, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p where p.oid = 'public.deal_checked_receipts(uuid)'::regprocedure`);
    expect(f).toEqual({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false });
  });
});
