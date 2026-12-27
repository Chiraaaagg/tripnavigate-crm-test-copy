import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { prng, type Prng } from '../helpers/audit-props';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SALES_B, TRAVELLERS, TRIP } from './acc-support';
import { ACC, ACC2, DEAL, HOTEL_ITEM, OWNER, PURCHASE, TRANSFER_ITEM, rid } from './acc3-relb-support';
import { auditHelpers, word } from './audit-support';
import { ACTIVITY, HOTEL, SELLING } from './b1-support';
import { PARTY } from './booking-form-support';
import { SQL as VISA_SQL, VISA_A, visaHelpers } from './visa-e-support';

/**
 * Random command sequences against a small reference model (branch
 * claude/bug-audit-tests): the prices and the draft of a booking, customer
 * receipts and a Purchase task. After every command: a refused command changed
 * no row; the stored values equal the model; the same request sent again has no
 * further effect; an old version is refused; a stored change has its audit row.
 *
 * Every sequence has a fixed seed (printed) and runs in one rolled-back
 * transaction, so a failure is replayed by its seed. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const m2 = model2Helpers(h as unknown as Parameters<typeof model2Helpers>[0], () => db);
const { one, owner } = h;
const visa = visaHelpers(() => db);

/** One fingerprint over the rows a command may touch, and the number of audit rows. */
async function snapshot(tables: string[]): Promise<{ rows: string; audits: number }> {
  await resetActor(db);
  const parts: string[] = [];
  for (const t of tables) {
    parts.push((await owner<{ m: string }>(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as m from public.${t} x`))[0]!.m);
  }
  const [a] = await owner<{ n: number }>('select count(*)::int as n from public.audit_events');
  return { rows: parts.join(','), audits: a!.n };
}

interface Command { name: string; actor: Actor; sql: string; params: unknown[]; /** What the model expects: 'ok', the refusal, or 'refused' for any refusal. */ expect: string; onOk?: (value: never) => void }

/** Sends one command, compares the answer with the model and checks the general rules. */
async function step(trace: string[], tables: string[], c: Command, r: Prng): Promise<void> {
  const before = await snapshot(tables);
  const answer = await h.trying(() => one(c.actor, c.sql, c.params));
  const after = await snapshot(tables);
  trace.push(`${c.name}=${word(answer)}`);
  const where = trace.join(' > ');
  if (c.expect === 'refused') expect(answer.ok, where).toBe(false);
  else expect(word(answer), where).toBe(c.expect);
  if (!answer.ok) {
    expect(after, `a refused command changes nothing: ${where}`).toEqual(before);
    return;
  }
  expect(after.audits, `a stored change has an audit row: ${where}`).toBeGreaterThan(before.audits);
  c.onOk?.(answer.value as never);
  if (r.chance(0.5)) {
    const again = await h.trying(() => one(c.actor, c.sql, c.params));
    expect(await snapshot(tables), `the same request again has no effect: ${where}`).toEqual(after);
    trace.push(`again=${word(again)}`);
  }
}

const SEEDS = [51, 52, 53, 54, 55, 56];
const done = (name: string, seed: number, trace: string[]) => console.info(`[audit] stateful ${name} | seed ${seed} | ${trace.length} steps`);

describe('prices per service and the booking draft', () => {
  const TABLES = ['booking_versions', 'booking_version_service_prices', 'booking_version_service_discounts', 'booking_version_commercials', 'booking_version_instalments'];
  it.each(SEEDS)('the stored total always equals its rows (seed %i)', async (seed) => {
    const r = prng(seed);
    const trace: string[] = [];
    await asOwner(db, async () => {
      await m2.servicePricesOn(true);
      const s = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_form_start($1) as r', [DEAL]);
      let rv = (await h.saveTravellers(OWNER, DEAL, s.rowVersion, TRAVELLERS)).rowVersion;
      for (const [type, facts] of [['hotel', HOTEL], ['activity', ACTIVITY]] as const) {
        rv = (await one<{ rowVersion: number }>(OWNER, 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r',
          [s.versionId, rv, null, type, JSON.stringify(facts), type === 'hotel' ? '4500000' : null,
            type === 'hotel' ? JSON.stringify({ kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null }) : null, [1, 2, 3, 4], rid()])).rowVersion;
      }
      rv = (await one<{ rowVersion: number }>(OWNER, 'select public.booking_trip_save($1, $2, $3::jsonb) as r', [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
      await resetActor(db);
      const rows = await owner<{ item_id: string; basis: string; quantity: number }>(
        'select service_item_id::text as item_id, basis, quantity from authz.sp_expected($1) order by item_no, basis', [s.versionId]);
      let total: bigint | null = null;
      for (let i = 0; i < 12; i += 1) {
        const stale = r.chance(0.2);
        const stranger = !stale && r.chance(0.1);
        const costAlone = !stale && !stranger && r.chance(0.15);
        const priced = rows.map(() => (r.chance(0.85) ? { cost: r.chance(0.5) ? r.int(1, 5_000_000) : null, markup: r.int(0, 3_000_000) } : null));
        const lines = rows.map((x, n) => ({ itemId: x.item_id, basis: x.basis,
          costPaise: priced[n]?.cost == null ? null : String(priced[n].cost), markupPaise: priced[n] ? String(priced[n].markup) : null }));
        if (costAlone) Object.assign(lines[0]!, { costPaise: '100', markupPaise: null });
        const next = priced.every((p) => p !== null)
          ? priced.reduce((acc, p, n) => acc + BigInt((p!.cost ?? 0) + p!.markup) * BigInt(rows[n]!.quantity), 0n) : null;
        await step(trace, TABLES, {
          name: 'prices', actor: stranger ? SALES_B : OWNER, sql: SP_SAVE_SQL,
          params: [s.versionId, stale ? rv - 1 : rv, JSON.stringify(lines), '[]', rid()],
          expect: stranger ? 'not_authorized' : stale ? 'version_changed' : costAlone ? 'invalid_input' : 'ok',
          onOk: (v: { rowVersion: number; sellingTotalPaise: string | null }) => {
            expect(v.sellingTotalPaise, trace.join(' > ')).toBe(next === null ? null : String(next));
            expect(v.rowVersion).toBe(rv + 1);
            rv = v.rowVersion;
            total = next;
          },
        }, r);
        expect(await m2.total(s.versionId), trace.join(' > ')).toBe(total === null ? null : String(total));
        const [c] = await owner<{ t: string | null }>('select selling_total_paise::text as t from public.booking_version_commercials where version_id = $1', [s.versionId]);
        expect(c?.t ?? null, trace.join(' > ')).toBe(total === null ? null : String(total));
      }
    });
    done('prices', seed, trace);
  });
});

describe('customer receipts', () => {
  const TABLES = ['customer_receipts', 'finance_journal_entries', 'finance_journal_lines'];
  type State = 'recorded' | 'verified' | 'rejected' | 'reversed';
  it.each(SEEDS)('the money held equals the checked receipts and every entry balances (seed %i)', async (seed) => {
    const r = prng(seed);
    const trace: string[] = [];
    await asOwner(db, async () => {
      await h.people();
      await h.book([HOTEL_ITEM]);
      const receipts: Array<{ id: string; amount: number; state: State; proof: boolean }> = [];
      for (let i = 0; i < 16; i += 1) {
        const x = receipts.length === 0 || r.chance(0.3) ? null : r.pick(receipts);
        if (!x) {
          const amount = r.int(1, 900_000);
          const fields = await h.fin.bankFields({ amountPaise: String(amount) });
          await step(trace, TABLES, { name: 'record', actor: ACC, sql: h.fin.RECORD, params: [DEAL, JSON.stringify(fields), rid()], expect: 'ok',
            onOk: (v: { id: string }) => { receipts.push({ id: v.id, amount, state: 'recorded', proof: false }); } }, r);
        } else if (x.state === 'recorded' && !x.proof && r.chance(0.5)) {
          await h.fin.proof(ACC, 'receipt', x.id, 'bank_proof');
          x.proof = true;
          trace.push('proof');
        } else {
          const kind = r.pick(['verify', 'verify', 'reject', 'reverse'] as const);
          const allowed = { verify: x.state === 'recorded' && x.proof, reject: x.state === 'recorded', reverse: x.state === 'verified' }[kind];
          // ACC2 checked the receipt, so (two people, the default) ACC2 may not take it back.
          const own = kind === 'reverse' && r.chance(0.4);
          await step(trace, TABLES, {
            name: `${kind}[${x.state}${x.proof ? '+proof' : ''}]${own ? ':own' : ''}`, actor: kind === 'reverse' && !own ? ACC : ACC2,
            sql: kind === 'verify' ? 'select public.receipt_verify($1, $2) as r' : `select public.receipt_${kind}($1, $2, $3, $4) as r`,
            params: kind === 'verify' ? [x.id, rid()] : [x.id, 'data_error', 'Synthetic reason for the audit', rid()],
            expect: allowed ? (own ? 'not_self_approval' : 'ok') : kind === 'verify' && x.state === 'recorded' ? 'evidence_required' : 'wrong_state',
            onOk: () => { x.state = ({ verify: 'verified', reject: 'rejected', reverse: 'reversed' } as const)[kind]; },
          }, r);
        }
        const held = receipts.filter((y) => y.state === 'verified').reduce((n, y) => n + y.amount, 0);
        expect(await h.fin.available(DEAL), trace.join(' > ')).toBe(String(held));
        const unbalanced = await owner(`select entry_id from public.finance_journal_lines group by entry_id having sum(debit_paise) <> sum(credit_paise)`);
        expect(unbalanced, trace.join(' > ')).toEqual([]);
        const stored = await owner<{ id: string; status: string }>('select id, status from public.customer_receipts where deal_id = $1', [DEAL]);
        expect(Object.fromEntries(stored.map((y) => [y.id, y.status])), trace.join(' > ')).toEqual(Object.fromEntries(receipts.map((y) => [y.id, y.state])));
      }
    });
    done('receipts', seed, trace);
  });
});

describe('the cost of a Purchase task', () => {
  const TABLES = ['fulfilment_tasks', 'purchase_cost_versions', 'purchase_quotes'];
  it.each(SEEDS)('versions count up by one and only the person at work writes them (seed %i)', async (seed) => {
    const r = prng(seed);
    const trace: string[] = [];
    await asOwner(db, async () => {
      await h.people();
      const b = await h.book([TRANSFER_ITEM], { selling: SELLING });
      await h.approveReal(b.versionId);
      const task = h.taskOf(b, 'transfer');
      const supplierId = await h.purchaseSupplier();
      await one(PURCHASE, 'select public.purchase_task_claim($1) as r', [task]);
      const quotes: string[] = [];
      const costs: string[] = [];
      for (let i = 0; i < 14; i += 1) {
        if (quotes.length === 0 || r.chance(0.25)) {
          await step(trace, TABLES, { name: 'quote', actor: PURCHASE, sql: 'select public.purchase_quote_add($1, $2, $3::jsonb) as r',
            params: [task, rid(), JSON.stringify({ supplierId, hotelName: 'Synthetic Transfer (fixture)', roomType: null, mealPlan: null,
              quotedCostPaise: String(r.int(1, 9_000_000)), holdUntil: null, cancellationTerms: null })],
            expect: 'ok', onOk: (v: { quoteId: string }) => { quotes.push(v.quoteId); } }, r);
          continue;
        }
        const bad = r.pick(['none', 'none', 'none', 'version', 'amount', 'quote', 'person'] as const);
        const amount = bad === 'amount' ? '0' : String(r.int(1, 9_000_000));
        await step(trace, TABLES, {
          name: `cost:${bad}`, actor: bad === 'person' ? OWNER : PURCHASE,
          sql: 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r',
          params: [task, bad === 'quote' ? rid() : r.pick(quotes), costs.length + (bad === 'version' ? r.pick([-1, 1]) : 0), amount, null, null, rid()],
          expect: { none: 'ok', version: 'version_changed', amount: 'invalid_input', quote: 'invalid_input', person: 'not_authorized' }[bad],
          onOk: (v: { versionNo: number }) => {
            costs.push(amount);
            expect(v.versionNo).toBe(costs.length);
          },
        }, r);
        await resetActor(db);
        const stored = await owner<{ a: string }>('select amount_paise::text as a from public.purchase_cost_versions where task_id = $1 order by version_no', [task]);
        expect(stored.map((x) => x.a), trace.join(' > ')).toEqual(costs);
      }
    });
    done('purchase cost', seed, trace);
  });
});

describe('the booking draft until it is confirmed', () => {
  const TABLES = ['booking_versions', 'booking_version_commercials', 'booking_version_instalments', 'fulfilment_tasks', 'deal_travellers'];
  it.each(SEEDS)('only the content that was shown is confirmed, once (seed %i)', async (seed) => {
    const r = prng(seed);
    const trace: string[] = [];
    await asOwner(db, async () => {
      const d = await h.draft([HOTEL_ITEM], { selling: SELLING });
      let rv = d.rowVersion;
      let selling = BigInt(SELLING);
      let plan = BigInt(SELLING);
      let confirmed = false;
      const seen = [(await h.readiness(OWNER, d.versionId)).contentHash];
      const planSql = 'select public.booking_instalments_save($1, $2, $3::jsonb) as r';
      const saved = (v: { rowVersion: number }) => {
        expect(v.rowVersion, trace.join(' > ')).toBe(rv + 1);
        rv = v.rowVersion;
      };
      for (let i = 0; i < 12; i += 1) {
        const kind = r.pick(['plan', 'plan', 'selling', 'confirm', 'confirm'] as const);
        const live = (await h.readiness(OWNER, d.versionId)).contentHash;
        if (kind === 'confirm') {
          const hash = r.chance(0.5) ? live : r.pick(seen);
          const ok = confirmed || (hash === live && plan === selling);
          if (confirmed) {
            // A repeated confirmation answers "existing" and changes nothing.
            const before = await snapshot(TABLES);
            const again = await h.trying(() => h.confirm(OWNER, d.versionId, hash));
            trace.push(`confirm again=${word(again)}`);
            expect(again.ok && (again.value as { outcome: string }).outcome, trace.join(' > ')).toBe('existing');
            expect(await snapshot(TABLES)).toEqual(before);
          } else {
            await step(trace, TABLES, { name: 'confirm', actor: OWNER, sql: 'select public.booking_confirm($1, $2) as r', params: [d.versionId, hash],
              expect: ok ? 'ok' : hash !== live ? 'version_changed' : 'not_ready', onOk: () => { confirmed = true; } }, r);
          }
        } else if (kind === 'plan') {
          const stale = r.chance(0.2);
          const next = r.chance(0.6) ? selling : BigInt(r.int(1000, 90_000_000));
          const first = next / BigInt(r.int(2, 5));
          await step(trace, TABLES, { name: `plan${stale ? ':old' : ''}`, actor: OWNER, sql: planSql,
            params: [d.versionId, stale ? rv - 1 : rv, JSON.stringify([
              { seq: 1, label: 'First', amountPaise: String(first), dueDate: '2027-01-10' }, { seq: 2, label: 'Second', amountPaise: String(next - first), dueDate: '2027-02-10' }])],
            expect: confirmed ? 'already_confirmed' : stale ? 'version_changed' : 'ok',
            onOk: (v: { rowVersion: number }) => { saved(v); plan = next; } }, { ...r, chance: () => false });
        } else {
          const next = BigInt(r.int(1000, 90_000_000));
          const before = await snapshot(TABLES);
          const answer = await h.trying(() => h.saveSelling(OWNER, d.versionId, rv, String(next)));
          trace.push(`selling=${word(answer)}`);
          expect(word(answer), trace.join(' > ')).toBe(confirmed ? 'already_confirmed' : 'ok');
          if (answer.ok) { saved(answer.value as { rowVersion: number }); selling = next; } else expect(await snapshot(TABLES)).toEqual(before);
        }
        seen.push((await h.readiness(OWNER, d.versionId)).contentHash);
        await resetActor(db);
        const [s] = await owner<{ sum: string; selling: string; tasks: number }>(
          `select (select sum(amount_paise)::text from public.booking_version_instalments where booking_version_id = $1) as sum,
                  (select selling_total_paise::text from public.booking_version_commercials where version_id = $1) as selling,
                  (select count(*)::int from public.fulfilment_tasks where deal_id = $2) as tasks`, [d.versionId, DEAL]);
        expect(s, trace.join(' > ')).toEqual({ sum: String(plan), selling: String(selling), tasks: confirmed ? 1 : 0 });
      }
    });
    done('booking draft', seed, trace);
  });
});

describe('the applications of a visa task', () => {
  const TABLES = ['visa_applications', 'visa_application_documents', 'fulfilment_tasks'];
  it.each(SEEDS)('each passenger moves alone and the task ends with the last one (seed %i)', async (seed) => {
    const r = prng(seed);
    const trace: string[] = [];
    await asOwner(db, async () => {
      const { taskId } = await visa.stickerTask();
      const people = (await visa.applicants(taskId)).map((a) => ({ id: a.applicationId, rv: a.rowVersion, open: true, remark: null as string | null }));
      for (let i = 0; i < 16; i += 1) {
        const a = r.pick(people);
        const withdraw = r.chance(0.3);
        const stale = r.chance(0.2);
        const bad = !stale && r.chance(0.15);
        const remark = `Synthetic remark ${i}`;
        const fields = withdraw ? { reason: 'Synthetic: the customer stays home', customerInformed: !bad } : bad ? { remark: 'x'.repeat(301) } : { remark };
        await step(trace, TABLES, {
          name: `${withdraw ? 'withdraw' : 'row'}${stale ? ':old' : ''}${bad ? ':bad' : ''}${a.open ? '' : '[closed]'}`, actor: VISA_A,
          sql: withdraw ? VISA_SQL.withdraw : VISA_SQL.setRow, params: [a.id, stale ? a.rv - 1 : a.rv, JSON.stringify(fields), rid()],
          expect: !a.open ? 'refused' : stale ? 'version_changed' : bad ? 'invalid_input' : 'ok',
          onOk: () => {
            a.rv += 1;
            if (withdraw) a.open = false;
            else a.remark = remark;
          },
        }, r);
        await resetActor(db);
        const stored = await owner<{ id: string; rv: number; open: boolean; remark: string | null }>(
          `select id, row_version as rv, state <> 'withdrawn' as open, remark from public.visa_applications where task_id = $1`, [taskId]);
        const byId = (list: typeof people) => Object.fromEntries(list.map((x) => [x.id, [x.rv, x.open, x.remark]]));
        expect(byId(stored), trace.join(' > ')).toEqual(byId(people));
        expect((await visa.taskRow(taskId)).status, trace.join(' > ')).toBe(people.some((x) => x.open) ? 'in_progress' : 'completed');
      }
    });
    done('visa task', seed, trace);
  });
});
