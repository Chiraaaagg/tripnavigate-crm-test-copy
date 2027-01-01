import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { HOTEL, TRANSFER } from './b1-support';
import { ACC, DEAL, OWNER, PURCHASE, REASON, SALES_B, SUPER, rid } from './acc-support';
import { FLIGHT_J, SQL3, VISA_J2, acc3Helpers } from './acc3-support';
import { type PricedItem, model2Helpers } from '../fixtures/billing/model2';

/**
 * Issues batch 6 (bills, implementer B): Purchase, Flight and Visa never see
 * bills or selling prices (contract-batch6-billing.md section 13.5, for the
 * bill objects of migrations 20261221000500..0750).
 *
 * One user each who holds only Purchase, only Flight, only Visa, plus Super
 * Admin and a Sales person who does not own the Deal:
 *   1. every bill read returns null (or refuses) and every bill command refuses;
 *   2. the reads a desk may open on the Deal (deal_completion, the flights
 *      tick) carry none of the money keys nor the synthetic amounts;
 *   3. the bill tables and deal_completions are closed to every API role;
 *   4. the audit rows of the bill commands contain no amount.
 *
 * Every scenario runs inside ONE rolled-back owner transaction. Synthetic data
 * only; the amounts are unmistakable (7,777,700 and 3,333,301 paise, a
 * discount of 777,701).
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
const { one, owner } = h;

const AMOUNTS = ['7777700', '3333301', '777701'];
const MONEY_KEYS = /costPaise|markupPaise|sellingPaise|lineTotalPaise|sellingTotalPaise|suggestedCostPaise|discounts|discountPaise|discountTotalPaise|grossTotalPaise|amountPaise|totalPaise/;
const ITEMS: PricedItem[] = [
  { type: 'hotel', facts: HOTEL, unitPaise: '7777700', discountPaise: '777701' },
  { type: 'transfer', facts: TRANSFER, unitPaise: '3333301' },
];

const OUTSIDERS: Array<[string, Actor]> = [['Purchase', PURCHASE], ['Flight', FLIGHT_J], ['Visa', VISA_J2], ['Super Admin', SUPER], ['other Sales', SALES_B]];

const BILL_READS: Array<[string, (deal: string, extra: { branch: string; doc: string | null }) => unknown[]]> = [
  ['select public.deal_bill_summary($1) as r', (d) => [d]],
  ['select public.bills_by_deal($1::jsonb, $2, $3) as r', () => ['{}', null, 25]],
  ['select public.bill_flight_splits($1) as r', (d) => [d]],
  ['select public.bill_flights_choice($1) as r', (d) => [d]],
  ['select public.bill_pilot_check($1, $2) as r', (_d, x) => [x.branch, '2026-12']],
  ['select public.bill_official_refs($1) as r', (_d, x) => [x.doc]],
];

function scan(value: unknown, label: string): void {
  const text = JSON.stringify(value ?? null);
  expect(text, label).not.toMatch(MONEY_KEYS);
  for (const a of AMOUNTS) expect(text, `${label}: ${a}`).not.toMatch(new RegExp(`(?<![0-9])${a}(?![0-9])`));
}

async function pilotOn(): Promise<string> {
  const [d] = await owner<{ e: string; b: string }>('select legal_entity_id as e, branch_id as b from public.deals where id = $1', [DEAL]);
  await one(SUPER, 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r', [d!.e, [d!.b], REASON]);
  return d!.b;
}

/** A model 2 Deal with a discount, approved, its package bill drafted and released by Accounts. */
async function billedDeal() {
  await h.docsOn();
  const branch = await pilotOn();
  const b = await m2.approved2(ITEMS);
  const [g] = await owner<{ group_id: string }>('select group_id from authz.cdoc_group_totals($1, $2)', [DEAL, b.versionId]);
  const d = await one<{ documentId: string; rowVersion: number; contentSha256: string }>(ACC, SQL3.docDraft,
    [DEAL, 'invoice', JSON.stringify({ billGroupId: g!.group_id }), rid()]);
  await one(ACC, SQL3.docRelease, [d.documentId, d.rowVersion, d.contentSha256, rid()]);
  return { b, branch, doc: d.documentId };
}

describe('desks and outsiders never see bills or selling prices', () => {
  it('every bill read returns null for Purchase, Flight, Visa, Super Admin and other Sales', async () => {
    await asOwner(db, async () => {
      const s = await billedDeal();
      for (const [who, actor] of OUTSIDERS) {
        for (const [sql, args] of BILL_READS) {
          const r = await h.attempt<unknown>(actor, sql, args(DEAL, { branch: s.branch, doc: s.doc }));
          if (r.ok) expect(r.value, `${who}: ${sql}`).toBeNull();
          else expect(r.code, `${who}: ${sql}`).toBe('42501');
        }
        const docs = await h.attempt<{ documents?: unknown[]; candidates?: unknown } | null>(actor, 'select public.deal_customer_documents($1) as r', [DEAL]);
        if (docs.ok && docs.value) scan(docs.value, `${who}: deal_customer_documents`);
      }
    });
  });

  it('every bill command refuses them (not_authorized)', async () => {
    await asOwner(db, async () => {
      const s = await billedDeal();
      const [doc] = await owner<{ row_version: number }>('select row_version from public.customer_documents where id = $1', [s.doc]);
      const commands: Array<[string, unknown[]]> = [
        ['select public.customer_document_mark_cost_checked($1, $2, $3) as r', [s.doc, doc!.row_version, rid()]],
        ['select public.bill_official_ref_add($1, $2::jsonb, $3) as r', [s.doc, JSON.stringify({ invoiceRef: 'SYN/1', totalPaise: '1' }), rid()]],
        ['select public.bill_official_none_mark($1, $2, $3) as r', [s.doc, 'Synthetic reason for no official invoice', rid()]],
        ['select public.bill_flights_separate_save($1, $2, $3) as r', [s.b.versionId, 1, false]],
      ];
      for (const [who, actor] of OUTSIDERS) {
        for (const [sql, args] of commands) {
          const r = await h.attempt(actor, sql, args);
          expect(r.ok, `${who}: ${sql}`).toBe(false);
          // A desk may meet the version check or the state check first on the booking command; never a success.
          if (!r.ok && !sql.includes('bill_flights_separate_save')) expect(r.code, `${who}: ${sql}`).toBe('42501');
        }
      }
    });
  });

  it('the reads a desk may open carry no money keys and none of the synthetic amounts', async () => {
    await asOwner(db, async () => {
      await billedDeal();
      for (const [who, actor] of [...OUTSIDERS, ['Owner', OWNER] as [string, Actor]]) {
        const completion = await h.attempt<unknown>(actor, 'select public.deal_completion($1) as r', [DEAL]);
        if (completion.ok) scan(completion.value, `${who}: deal_completion`);
        const choice = await h.attempt<unknown>(actor, 'select public.bill_flights_choice($1) as r', [DEAL]);
        if (choice.ok) scan(choice.value, `${who}: bill_flights_choice`);
      }
    });
  });
});

describe('tables and audit', () => {
  it('the bill tables and deal_completions: row level security on, no privilege for any API role', async () => {
    await asOwner(db, async () => {
      const tables = ['deal_bill_groups', 'bill_group_members', 'bill_version_options', 'customer_document_group_counters',
        'customer_document_cost_checks', 'bill_flight_batch_splits', 'customer_document_official_refs', 'bill_pilot_official_extras',
        'deal_completions'];
      const rows = await owner<{ t: string; rls: boolean }>(
        `select c.relname as t, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = any ($1::text[])`, [tables]);
      expect(rows.map((r) => r.t).sort()).toEqual([...tables].sort());
      for (const r of rows) {
        expect(r.rls, r.t).toBe(true);
        for (const role of ['anon', 'authenticated', 'service_role']) {
          for (const priv of ['select', 'insert', 'update', 'delete']) {
            const [p] = await owner<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [role, `public.${r.t}`, priv]);
            expect(p!.ok, `${role} ${priv} ${r.t}`).toBe(false);
          }
        }
      }
    });
  });

  it('the audit rows written while billing a discounted Deal carry no amount; refusal hints carry none either', async () => {
    await asOwner(db, async () => {
      const from = await h.lastAuditId();
      const s = await billedDeal();
      for (const r of (await h.auditsSince(from)).filter((x) => /bill|customer_document|deal\./.test(x.action))) {
        h.expectNoAmountIn(r.details, AMOUNTS, r.action);
      }
      const refused = await h.attempt(ACC, 'select public.bill_flights_separate_save($1, $2, $3) as r', [s.b.versionId, 0, true]);
      expect(refused.ok).toBe(false);
      const hint = refused.ok ? '' : `${refused.error} ${refused.hint ?? ''}`;
      for (const a of AMOUNTS) expect(hint, a).not.toContain(a);
    });
  });
});
