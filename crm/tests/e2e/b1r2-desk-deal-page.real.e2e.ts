import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { BookingPanelSchema } from '../../src/modules/fulfilment/commands';
import { toBookingPanelView } from '../../src/modules/fulfilment/dto';
import {
  HOTEL, ROUTES, USERS, type UserKey, VISA, allLiveOff, approveBooking, asUser, bookingWithTrip, configured, dayFromToday, freshDeal, prepareUsers, q,
  restoreSwitches3, saveSwitches3, session, stamp, supplierConfirmedHotel, switchesOn3,
} from './acc3-real-support';

/**
 * The Deal page of the Visa and passport desk on the disposable local stack:
 * writes down what the page header says and what each of the three booking
 * reads behind it answers. Synthetic data only.
 */
test.skip(!configured, 'needs the real local stack (TEST_DATABASE_URL, Supabase URL and keys)');
test.setTimeout(8 * 60_000);

const OUT = 'test-results/real-journey/desk-deal-page';
let secrets: Record<UserKey, string>;
test.beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  await saveSwitches3();
  secrets = await prepareUsers();
  await switchesOn3({ changes: true, serviceChanges: true });
});
test.afterAll(async () => {
  await allLiveOff();
  await restoreSwitches3();
});

async function answers(userId: string, dealId: string) {
  const out: Record<string, unknown> = {};
  for (const fn of ['booking_form_get', 'booking_panel', 'deal_services']) {
    try {
      const r = await asUser<Record<string, unknown> | null>(userId, `select public.${fn}($1) as r`, [dealId]);
      out[fn] = r === null ? null : { version: r.version ?? null, task: r.task ?? null };
      if (fn === 'booking_panel' && r) {
        try {
          toBookingPanelView({} as never, { id: dealId } as never, BookingPanelSchema.parse(r));
          out.panelView = 'built';
        } catch (e) {
          out.panelView = `${(e as Error).name}: ${(e as Error).message}`;
        }
      }
    } catch (e) {
      out[fn] = `error ${(e as { code?: string }).code}: ${(e as Error).message}`;
    }
  }
  return out;
}

test('the Deal page of the Visa desk before and during a change', async ({ browser }) => {
  const dealId = await freshDeal(`B1R2DP-${stamp}`);
  const v = await bookingWithTrip(dealId, 40, 43, 118, { items: [['hotel', { ...HOTEL, checkIn: dayFromToday(40), checkOut: dayFromToday(43) }], ['visa', VISA]] });
  await approveBooking(dealId, v.versionId);
  await supplierConfirmedHotel(dealId);
  const [task] = await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'visa'`, [dealId]);
  await asUser(USERS.visa.id, 'select public.visa_task_claim($1) as r', [task!.id]);
  const visa = await session(browser, 'visa', secrets);
  const facts: Record<string, unknown> = {};
  const look = async (when: string) => {
    await visa.page.goto(ROUTES.deal(dealId, 'documents'));
    await expect(visa.page.getByRole('list', { name: 'Documents you can open' })).toContainText('id-1.pdf');
    facts[when] = {
      header: (await visa.page.locator('main').innerText()).split('\n').filter(Boolean).slice(0, 10),
      reads: await answers(USERS.visa.id, dealId),
    };
    await visa.page.screenshot({ path: `${OUT}/${when}.png` });
  };
  await look('before');
  const made = await asUser<{ changeRequestId?: string; id?: string }>(USERS.sales.id, 'select public.booking_change_request_create($1, $2::jsonb, $3) as r', [dealId,
    JSON.stringify({ kind: 'change', itemIds: [v.itemIds[0]], changeSummary: 'Synthetic: another date', reason: 'Synthetic: the customer asked for it' }), randomUUID()]);
  await asUser(USERS.sales.id, 'select public.booking_change_open_version($1, $2) as r', [made.changeRequestId ?? made.id, randomUUID()]);
  await look('during');
  writeFileSync(`${OUT}/facts.json`, JSON.stringify(facts, null, 2));
  console.log(`DESK-DEAL-PAGE ${JSON.stringify(facts)}`);
  await visa.ctx.close();
});
