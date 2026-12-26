import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeDues } from '@/modules/accounts-desk/dues';
import { normalisePhone, paiseToFixedText } from '@/modules/fulfilment/booking-form-model';
import { toFreeText } from '@/modules/integration/bitrix/trip-facts';
import { prng, wildText } from '../helpers/audit-props';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { DEAL, HOTEL_ITEM, dayFrom, today } from './acc-support';
import { auditHelpers } from './audit-support';

/**
 * The same rule written twice, once in TypeScript (what a screen shows before
 * it saves) and once in SQL (what is stored): both must give one answer
 * (branch claude/bug-audit-tests). Fixed seeds, synthetic values only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});
const h = auditHelpers(() => db);

describe('TypeScript and SQL agree', () => {
  it('phone numbers: what the form accepts the database stores unchanged', async () => {
    const digits = fc.array(fc.constantFrom('+', '9', '1', '6', '5', '0', ' ', '-', '(', ')'), { maxLength: 18 }).map((x) => x.join(''));
    const mobile = fc.tuple(fc.integer({ min: 5, max: 9 }), fc.integer({ min: 0, max: 999_999_999 })).map(([a, b]) => `${a}${String(b).padStart(9, '0')}`);
    const samples = (await fc.sample(fc.oneof(digits, mobile, mobile.map((x) => `+91 ${x}`), wildText(16)), { seed: 6001, numRuns: 3000 }))
      .filter((x) => !x.includes('\u0000') && x.isWellFormed());
    const accepted = samples.map((v) => normalisePhone(v)).filter((v): v is string => typeof v === 'string');
    const rows = await db.query<{ v: string; p: string | null }>(
      'select v, authz.bf_phone(v) as p from unnest($1::text[]) with ordinality as t(v, n) order by n', [accepted]);
    console.info(`[audit] parity phone | seed 6001 | ${samples.length} values | accepted by the form ${accepted.length}`);
    expect(accepted.length).toBeGreaterThan(500);
    expect(rows.filter((r) => r.p !== r.v).slice(0, 5)).toEqual([]);
  });

  it('amounts as text: the same rupees and paise', async () => {
    const samples = (await fc.sample(fc.bigInt({ min: 0n, max: 99_999_999_999_999n }), { seed: 6002, numRuns: 2000 })).map(String);
    const rows = await db.query<{ p: string; t: string }>(
      'select p::text as p, authz.acct_amount_text(p) as t from unnest($1::bigint[]) with ordinality as t(p, n) order by n', [samples]);
    console.info(`[audit] parity amount text | seed 6002 | ${samples.length} values`);
    expect(rows.filter((r) => paiseToFixedText(BigInt(r.p)) !== r.t).slice(0, 5)).toEqual([]);
  });

  it.each([61, 62, 63, 64, 65, 66])('dues of a booking with a random plan and random receipts (seed %i)', async (seed) => {
    const r = prng(seed);
    await asOwner(db, async () => {
      await h.people();
      const plan = Array.from({ length: r.int(1, 5) }, (_, i) => ({ seq: i + 1, label: `Part ${i + 1}`, amountPaise: String(r.int(1, 4_000_000)), dueDate: dayFrom(r.int(-6, 12)) }));
      const total = plan.reduce((n, p) => n + BigInt(p.amountPaise), 0n);
      const b = await h.book([HOTEL_ITEM], { plan, selling: String(total) });
      await h.approve(b.versionId);
      let money = 0n;
      for (let i = 0; i <= r.int(1, 3); i += 1) {
        if (i > 0) {
          const amount = BigInt(r.int(1, Number(total)));
          await h.receipt(DEAL, String(amount));
          money += amount;
        }
        await resetActor(db);
        const [row] = await db.query<Record<string, string | null>>(
          `select total::text, money::text, balance::text, overdue::text, due_now::text, credit::text, next_due_date::text, status
           from authz.dues_compute('{}', '{}', '{}', true, $1, true)`, [DEAL]);
        const ts = computeDues({ totalPaise: String(total), moneyPaise: String(money), instalments: plan.map((p) => ({ seq: p.seq, dueDate: p.dueDate, amountPaise: p.amountPaise })), today: today() });
        expect(row, JSON.stringify({ seed, plan, money: String(money) })).toEqual({
          total: String(total), money: String(money), balance: ts.balancePaise, overdue: ts.overduePaise, due_now: ts.dueNowPaise, credit: ts.creditPaise,
          next_due_date: ts.nextDue?.date ?? null, status: ts.status,
        });
      }
    });
    console.info(`[audit] parity dues | seed ${seed}`);
  });

  const cutText = async () => {
    // A character outside the basic plane that sits on the limit is two units in TypeScript.
    const cut = toFreeText(`${'a'.repeat(9)}😀 and more`, 10).value;
    const answer = await asOwner(db, () => h.trying(() => h.owner(`select ($1::jsonb) ->> 't' as t`, [JSON.stringify({ t: cut })])));
    console.info(`[audit] text cut inside a character, sent as jsonb | ${answer.ok ? 'stored' : `${answer.code} ${answer.error}`}`);
    return answer.ok;
  };
  it('today: a note cut inside a character is refused by the database', async () => {
    expect(await cutText()).toBe(false);
  });
  it.fails('expected: a note cut to its limit can be stored', async () => {
    expect(await cutText()).toBe(true);
  });
});
