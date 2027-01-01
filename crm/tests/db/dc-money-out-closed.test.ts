import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACC, DEAL, HOTEL_ITEM, PURCHASE, SQL, accHelpers, rid, today } from './acc-support';

/**
 * Declutter DC3 (DB-P), migration 20261214000330_dc_money_out_closed: the old
 * money-out commands close behind the switch payments_tracking.
 *
 *   - Switch Off: the old path (payment request, approval, recording,
 *     verification) works exactly as before, and an old live request still
 *     blocks a new cost (authz.purchase_has_live_payment).
 *   - Switch On: each replaced command refuses feature_off (55000) before it
 *     reads anything; supplier_payment_request_cancel stays callable (release
 *     step 4b); supplier file and invoice uploads stay open; old requests no
 *     longer block a new cost.
 *   - Static proof: each replaced body is its newest source body (file:line in
 *     the migration header) plus exactly one added line, and keeps its
 *     attributes and grants.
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

const GATE_LINE = '  perform authz.dc_money_out_refuse(); -- DC (20261214000330)';
const MIGRATIONS = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');

/** Each replaced command, its newest source (file and first line) and a call with throw-away arguments. */
const CLOSED: Array<{ name: string; file: string; line: number; sql: string; args: () => unknown[] }> = [
  { name: 'supplier_payment_request_create', file: '20261130000200_supplier_money.sql', line: 947, sql: SQL.paymentCreate,
    args: () => [crypto.randomUUID(), '{}', rid()] },
  { name: 'supplier_payment_request_resubmit', file: '20261130000200_supplier_money.sql', line: 954,
    sql: 'select public.supplier_payment_request_resubmit($1, $2::jsonb, $3) as r', args: () => [crypto.randomUUID(), '{}', rid()] },
  { name: 'supplier_payment_decide', file: '20261206000200_conflict_code_all.sql', line: 7086, sql: SQL.paymentDecide,
    args: () => [crypto.randomUUID(), 'approve', null, 1, rid()] },
  { name: 'supplier_payment_record', file: '20261206000200_conflict_code_all.sql', line: 7152, sql: SQL.paymentRecord,
    args: () => [crypto.randomUUID(), today(), 'upi', 'SYN-REF-1', crypto.randomUUID(), 1, rid()] },
  { name: 'supplier_payment_verify', file: '20261206000200_conflict_code_all.sql', line: 7255, sql: SQL.paymentVerify,
    args: () => [crypto.randomUUID(), 1, rid()] },
  { name: 'company_funding_decide', file: '20261206000200_conflict_code_all.sql', line: 2556,
    sql: 'select public.company_funding_decide($1, $2, $3, $4, $5) as r', args: () => [crypto.randomUUID(), 'approve', null, 1, rid()] },
  { name: 'company_funding_mark_recovered', file: '20261206000200_conflict_code_all.sql', line: 2609,
    sql: 'select public.company_funding_mark_recovered($1, $2, $3, $4) as r', args: () => [crypto.randomUUID(), 'Recovered from the customer', 1, rid()] },
  { name: 'supplier_document_review', file: '20261206000200_conflict_code_all.sql', line: 7026, sql: SQL.docReview,
    args: () => [crypto.randomUUID(), 'accept', null, 1, rid()] },
  { name: 'flight_direct_payment_save', file: '20261206000200_conflict_code_all.sql', line: 3713,
    sql: 'select public.flight_direct_payment_save($1, $2, $3::jsonb, $4) as r', args: () => [crypto.randomUUID(), 1, '{}', rid()] },
  { name: 'flight_payment_request_create', file: '20261201000210_flight_money_commands.sql', line: 934, sql: SQL.flightPaymentRequest,
    args: () => [crypto.randomUUID(), '{}', rid()] },
  { name: 'visa_fee_send', file: '20261204000330_cancellation_flight_visa.sql', line: 703,
    sql: 'select public.visa_fee_send($1, $2, $3::jsonb, $4) as r', args: () => [crypto.randomUUID(), 1, '{}', rid()] },
  { name: 'expense_record_accept', file: '20261119000500_b11_department_forms.sql', line: 1250,
    sql: 'select public.expense_record_accept($1, $2, $3) as r', args: () => [crypto.randomUUID(), 1, rid()] },
  { name: 'expense_record_return', file: '20261119000500_b11_department_forms.sql', line: 1258,
    sql: 'select public.expense_record_return($1, $2, $3, $4) as r', args: () => [crypto.randomUUID(), 1, 'Returned for a synthetic reason', rid()] },
  { name: 'supplier_verify', file: '20261206000200_conflict_code_all.sql', line: 7392, sql: 'select public.supplier_verify($1, $2) as r',
    args: () => [crypto.randomUUID(), 1] },
  { name: 'supplier_add_beneficiary', file: '20261005000100_purchase_hotel_procurement.sql', line: 659, sql: SQL.supplierBeneficiary,
    args: () => [crypto.randomUUID(), rid(), '{}'] },
  { name: 'flight_supplier_add_beneficiary', file: '20261201000210_flight_money_commands.sql', line: 1601,
    sql: 'select public.flight_supplier_add_beneficiary($1, $2, $3::jsonb) as r', args: () => [crypto.randomUUID(), rid(), '{}'] },
  { name: 'supplier_approve_beneficiary', file: '20261206000200_conflict_code_all.sql', line: 6805, sql: SQL.supplierApproveBeneficiary,
    args: () => [crypto.randomUUID(), 1] },
];

/**
 * Issues batch 3 (payment approval) re-created five of these bodies and purchase_has_live_payment; each
 * one's newest source is now its PA migration, which already carries the gate (see tests/db/pa-*.test.ts).
 */
const PA_SOURCE: Record<string, { file: string; line: number }> = {
  supplier_payment_request_create: { file: '20261218000300_pa_request_commands.sql', line: 95 },
  supplier_payment_request_resubmit: { file: '20261218000300_pa_request_commands.sql', line: 104 },
  supplier_payment_decide: { file: '20261218000300_pa_request_commands.sql', line: 350 },
  supplier_add_beneficiary: { file: '20261218000320_pa_bank_details.sql', line: 64 },
  supplier_approve_beneficiary: { file: '20261218000320_pa_bank_details.sql', line: 122 },
};

async function switchOn(on = true): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set payments_tracking = $1 where id', [on]);
}

/** The body of a function as written in its source migration: the text between "as $$" and the closing "$$;". */
function sourceBody(file: string, line: number): string {
  const lines = readFileSync(join(MIGRATIONS, file), 'utf8').split('\n');
  const end = lines.findIndex((l, i) => i >= line - 1 && l === '$$;');
  expect(end, `${file}:${line} closes`).toBeGreaterThan(line - 1);
  const text = lines.slice(line - 1, end + 1).join('\n');
  return text.slice(text.indexOf('$$') + 2, text.lastIndexOf('$$'));
}

/**
 * Hotel task with an agreed cost, a go-ahead and supplier confirmation; a verified customer receipt that covers the
 * deposit (so no company funding request is created, as in acc-support everyKind); a live deposit request (switch Off).
 */
async function liveRequest() {
  await h.addAcc2();
  const b = await h.book([HOTEL_ITEM]);
  await h.approve(b.versionId);
  const task = h.taskOf(b, 'hotel');
  await h.supplierConfirmed(task);
  await h.receipt(DEAL, '2500000');
  const request = await h.purchaseRequest(task, 2_000_000);
  return { task, request };
}

const hasLive = async (task: string) => (await owner<{ v: boolean }>('select authz.purchase_has_live_payment($1) as v', [task]))[0]!.v;

describe('switch Off: the old path behaves as before', () => {
  it('request, approval, recording and verification work; a live request blocks a new cost', async () => {
    await asOwner(db, async () => {
      const { task, request } = await liveRequest();
      expect(await hasLive(task)).toBe(true);
      await h.payThrough(request.id, 'verified');
      const [row] = await owner<{ status: string }>('select status from public.supplier_payment_requests where id = $1', [request.id]);
      expect(row!.status).toBe('verified');
      expect(await hasLive(task)).toBe(true);
    });
  });
});

describe('switch On', () => {
  it('each replaced command refuses feature_off before reading anything', async () => {
    await asOwner(db, async () => {
      await switchOn();
      for (const c of CLOSED) {
        for (const actor of [PURCHASE, ACC]) await refused(actor, c.sql, c.args(), 'feature_off', '55000');
      }
    });
  });

  it('cancel stays callable; old requests stop blocking a new cost; uploads stay open; Off again restores the old rule', async () => {
    await asOwner(db, async () => {
      const { task, request } = await liveRequest();
      await switchOn();
      expect(await hasLive(task)).toBe(false);
      const invoice = await h.uploadDoc(task, { number: 'SYN-INV-DC3' });
      expect(invoice).toMatchObject({ outcome: 'created' });
      expect(await h.moneyFile(PURCHASE, task, 'credit_note')).toMatch(/^[0-9a-f-]{36}$/);
      await switchOn(false);
      expect(await hasLive(task)).toBe(true);
      await switchOn();
      const cancelled = await one<{ status: string }>(PURCHASE, SQL.paymentCancel, [request.id, await h.paymentRv(request.id), rid()]);
      expect(cancelled.status).toBe('cancelled');
    });
  });
});

describe('static proof of the replaced bodies', () => {
  it('each body is its newest source plus the one gate line; attributes and grants kept', async () => {
    for (const c of CLOSED) {
      const rows = await db.query<{ src: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean }>(
        `select p.prosrc as src, p.prosecdef as secdef, p.proconfig as config,
                has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`, [c.name]);
      expect(rows, c.name).toHaveLength(1);
      const pa = PA_SOURCE[c.name];
      if (pa) {
        // Issues batch 3: the body is exactly its PA source (the gate is written there).
        expect(rows[0]!.src, c.name).toBe(sourceBody(pa.file, pa.line));
        expect(rows[0], c.name).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true });
        continue;
      }
      const source = sourceBody(c.file, c.line);
      expect(source.split('\nbegin\n'), `${c.name}: one top-level begin`).toHaveLength(2);
      expect(rows[0]!.src, c.name).toBe(source.replace('\nbegin\n', `\nbegin\n${GATE_LINE}\n`));
      expect(rows[0], c.name).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true });
    }
    const [live] = await db.query<{ src: string }>(`select prosrc as src from pg_proc where oid = 'authz.purchase_has_live_payment(uuid)'::regprocedure`);
    // Issues batch 3 (20261218000300): an approval-flow request still waiting or approved counts while the switch is On.
    expect(live!.src).toContain("(not authz.dc_switch_on('payments_tracking') and p.status in ('pending', 'approved', 'paid', 'verified'))");
    expect(live!.src).toBe(sourceBody('20261218000300_pa_request_commands.sql', 430));
    const [cancel] = await db.query<{ src: string }>(
      `select prosrc as src from pg_proc where oid = 'public.supplier_payment_request_cancel(uuid, integer, uuid)'::regprocedure`);
    expect(cancel!.src).not.toContain('dc_money_out_refuse');
  });
});
