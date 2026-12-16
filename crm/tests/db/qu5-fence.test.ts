import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { DEAL, FLIGHT, HOTEL_ITEM, OWNER, PURCHASE, SALES_B, VISA, accHelpers, allKeys } from './acc-support';
import { landed } from './acc2-support';

/**
 * Issues batch 5 (QU5) fence (contract-batch5-queues.md 9, qu5-fence):
 *
 *   - Purchase-only, Flight-only, Visa-only and Sales-only users are refused
 *     manager_approvals_decided, accounts_deal_search and
 *     accounts_payment_claims_search (not_authorized, 42501).
 *   - deal_google_review_get returns null for the three desk-only users and
 *     for a Sales person who does not own the Deal (implementer C's migration
 *     20261220000500; the case waits until that file is on the branch).
 *   - Notice items for a Purchase-only recipient carry only allowlisted params
 *     and no selling price, margin or customer payment field.
 *
 * Actors (tests/db/acc-support.ts): PURCHASE Purchase Jodhpur; FLIGHT Moved
 * Staff + Flight (addFlightPeople); VISA Visa Jodhpur (no Accounts role here);
 * OWNER Sales Delhi A (owns SYN-DEL-001); SALES_B Sales Delhi B.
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
const { one } = h;

const DECIDED = 'select public.manager_approvals_decided() as r';
const SEARCH = 'select public.accounts_deal_search($1) as r';
const CLAIMS_SEARCH = 'select public.accounts_payment_claims_search($1, $2) as r';
const REVIEW_GET = 'select public.deal_google_review_get($1) as r';

/** Notice params keys allowed by authz.notice_params_ok (batch 5 adds serviceName). */
const NOTICE_PARAM_KEYS = ['dealReference', 'department', 'refNo', 'serviceType', 'versionNo', 'status', 'serviceName'];
const COMMERCIAL_KEY = /selling|margin|price|paise|amount|payer|payment|claim|receipt|customer/i;

const DESK_AND_SALES = [
  ['Purchase-only', PURCHASE],
  ['Flight-only', FLIGHT],
  ['Visa-only', VISA],
  ['Sales owner', OWNER],
  ['other Sales', SALES_B],
] as const;

describe('QU5 fence: Manager and Accounts reads', () => {
  it('desk-only and Sales-only users are refused the decided list and both Accounts searches', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      for (const [, actor] of DESK_AND_SALES) {
        await h.refused(actor, DECIDED, [], 'not_authorized', '42501');
        await h.refused(actor, SEARCH, ['SYN-DEL'], 'not_authorized', '42501');
        await h.refused(actor, CLAIMS_SEARCH, ['all', 'SYN-DEL'], 'not_authorized', '42501');
      }
    });
  });
});

describe('QU5 fence: Google review read', () => {
  it.skipIf(!landed('deal_google_review_get'))('null for Purchase-only, Flight-only, Visa-only and a Sales person who does not own the Deal', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      await h.book([HOTEL_ITEM]);
      // Control: the Sales owner reads it once the booking is confirmed.
      expect(await one(OWNER, REVIEW_GET, [DEAL])).not.toBeNull();
      for (const [name, actor] of [['Purchase-only', PURCHASE], ['Flight-only', FLIGHT], ['Visa-only', VISA], ['other Sales', SALES_B]] as const) {
        expect(await one(actor, REVIEW_GET, [DEAL]), name).toBeNull();
      }
    });
  });
});

describe('QU5 fence: task notices for a Purchase-only recipient', () => {
  it('only allowlisted params; no selling price, margin or customer payment field', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      const b = await h.book([HOTEL_ITEM]);
      const task = h.taskOf(b, 'hotel');
      const rows = await h.notices(undefined, PURCHASE.userId!);
      expect(rows.some((n) => n.kind === 'task_new' && n.task_id === task), 'a task_new notice for the hotel task').toBe(true);
      for (const n of rows) {
        for (const key of Object.keys(n.params)) expect(NOTICE_PARAM_KEYS, `${n.kind}: ${key}`).toContain(key);
      }
      const inbox = await h.inbox(PURCHASE);
      expect(inbox.items.length).toBeGreaterThan(0);
      for (const item of inbox.items) {
        for (const key of Object.keys(item.params)) expect(NOTICE_PARAM_KEYS, `${item.kind}: ${key}`).toContain(key);
      }
      for (const key of allKeys(inbox)) expect(key, key).not.toMatch(COMMERCIAL_KEY);
    });
  });
});
