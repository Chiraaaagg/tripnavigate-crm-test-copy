import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACCOUNTS, DEAL, DEAL_AMD, MANAGER, OWNER, PURCHASE, SALES_AMD, SALES_B } from './b1-support';
import { BUSINESS, PERSONAL, SQL, rid, vnHelpers } from './vn-support';

/**
 * Phone search, migration 20261211000200 (contract phone-search-contract.md
 * section 4.6, owner answer O5; test T-DB-15): the Customers register search
 * (public.customer_party_search, the Bill To picker) matches a phone number
 * only when it is typed in full. A 10-digit Indian mobile finds a party stored
 * as ten digits or as +91 and ten digits; a foreign number is found when typed
 * in full with its +. Any 4 or more digits, the last ten digits of a longer
 * number and nine digits find nothing by phone. Name and GSTIN matching and the
 * Deal gate are unchanged. Not behind the phone_search switch.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = vnHelpers(() => db);
const { one, owner, refused } = h;

type Created = { partyId: string };
const create = (fields: unknown, actor: Actor = OWNER, deal: string = DEAL) =>
  one<Created>(actor, SQL.partyCreate, [deal, JSON.stringify(fields), rid()]);
const search = async (actor: Actor, q: string, deal: string | null = null) =>
  (await one<{ items: Array<{ id: string }>; hasMore: boolean }>(actor, SQL.partySearch, [q, deal, 20, 0])).items.map((x) => x.id);

/** A personal party stored with +91 in front of the ten digits (synthetic). */
const PLUS91 = { ...PERSONAL, name: 'Synthetic Plus Ninety One', phone: '+919876500031', email: 'plus.ninety.one@example.test' };

async function parties() {
  await owner('update public.workflow_settings set phone_search = false where id');
  const personal = (await create(PERSONAL)).partyId;
  const plus91 = (await create(PLUS91)).partyId;
  const business = (await create(BUSINESS)).partyId;
  const stored = await owner<{ id: string; phone: string }>('select id, phone from public.customer_parties where id = any ($1::uuid[])',
    [[personal, plus91, business]]);
  expect(new Map(stored.map((r) => [r.id, r.phone]))).toEqual(new Map([
    [personal, PERSONAL.phone], [plus91, '+919876500031'], [business, BUSINESS.phone]]));
  return { personal, plus91, business };
}

describe('register search by phone: full number only', () => {
  it('a full number finds the party: ten digits stored, +91 stored, foreign number typed in full', async () => {
    await asOwner(db, async () => {
      const p = await parties();
      for (const q of ['9876500021', '+91 98765 00021', '+91-98765-00021', '09876500021', '919876500021', '(98765) 00021']) {
        expect(await search(OWNER, q), q).toEqual([p.personal]);
      }
      for (const q of ['9876500031', '+919876500031', '+91 98765-00031', '0 98765 00031']) {
        expect(await search(OWNER, q), q).toEqual([p.plus91]);
      }
      for (const q of ['+971501234567', '+971 50 123 4567', '+971-50-123-4567', '+971 (50) 1234567']) {
        expect(await search(OWNER, q), q).toEqual([p.business]);
      }
      // Readers are unchanged: Manager and Accounts find it, another branch and Purchase do not.
      for (const actor of [SALES_B, MANAGER, ACCOUNTS]) expect(await search(actor, '9876500021')).toEqual([p.personal]);
      for (const actor of [SALES_AMD, PURCHASE]) expect(await search(actor, '9876500021')).toEqual([]);
    });
  });

  it('parts of a number find nothing by phone', async () => {
    await asOwner(db, async () => {
      await parties();
      for (const q of [
        '0021', '00021', '9876', '98765', '6500021', '987650002', // four or more digits, nine digits
        '1501234567', '501234567', // the last ten / nine digits of the foreign number
        '971501234567', // the foreign number without its +
        '+97150123', // a part of the foreign number with its +
        '98765000211', // eleven digits
        '+919876500021' + '1', // a longer number
      ]) {
        expect(await search(OWNER, q), q).toEqual([]);
      }
    });
  });

  it('name and GSTIN matching and the Deal gate are unchanged', async () => {
    await asOwner(db, async () => {
      const p = await parties();
      expect(await search(OWNER, 'synthetic per')).toEqual([p.personal]);
      expect(await search(OWNER, 'ninety')).toEqual([p.plus91]);
      expect(await search(OWNER, '08abcde')).toEqual([p.business]);
      expect(await search(OWNER, '08ABCDE1234F1Z5')).toEqual([p.business]);
      expect(await search(OWNER, 'synthetic', DEAL)).toHaveLength(3);
      expect(await search(OWNER, '9876500021', DEAL)).toEqual([p.personal]);
      await refused(SALES_AMD, SQL.partySearch, ['9876500021', DEAL, 20, 0], '42501');
      await refused(PURCHASE, SQL.partySearch, ['9876500021', DEAL, 20, 0], '42501');
      expect(await search(SALES_AMD, '9876500021', DEAL_AMD)).toEqual([]);
      // Under two characters: nothing, as before.
      expect(await search(OWNER, '9')).toEqual([]);
    });
  });

  it('works the same with the phone_search switch On (the register rule is not behind it)', async () => {
    await asOwner(db, async () => {
      const p = await parties();
      await owner('update public.workflow_settings set phone_search = true where id');
      expect(await search(OWNER, '9876500021')).toEqual([p.personal]);
      expect(await search(OWNER, '0021')).toEqual([]);
    });
  });
});
