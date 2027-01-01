import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, MANAGER, OWNER, PURCHASE, SALES_B } from './acc-support';
import { FLIGHT_J, MANAGER_F, VISA_J2, acc3Helpers } from './acc3-support';

/**
 * Issues batch 6 (lead decision, 17 December 2026): public.bills_area_open()
 * (20261221000760), the gate of the Accounts › Bills menu entry, pages and
 * actions. False while customer documents is Off; true for Accounts of a
 * company with customer documents On and for the Manager of a branch in that
 * company; false for Sales, Purchase, Flight and Visa whatever the switch.
 *
 * Every scenario runs inside ONE rolled-back owner transaction. Synthetic data
 * only.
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
const OPEN = 'select public.bills_area_open() as r';

const READERS: Array<[string, Actor]> = [['Accounts', ACC], ['Manager', MANAGER]];
const OTHERS: Array<[string, Actor]> = [['Sales owner', OWNER], ['other Sales', SALES_B], ['Purchase', PURCHASE], ['Flight', FLIGHT_J], ['Visa', VISA_J2], ['Manager who also holds Flight', MANAGER_F]];

describe('public.bills_area_open', () => {
  it('is false for everyone while customer documents is Off', async () => {
    await asOwner(db, async () => {
      await h.docsOn(false);
      for (const [who, actor] of [...READERS, ...OTHERS]) expect(await one<boolean>(actor, OPEN), who).toBe(false);
    });
  });

  it('is true for Accounts and the branch Manager of the company once customer documents is On; false for Sales and the desks', async () => {
    await asOwner(db, async () => {
      await h.docsOn(true);
      for (const [who, actor] of READERS) expect(await one<boolean>(actor, OPEN), who).toBe(true);
      for (const [who, actor] of OTHERS) expect(await one<boolean>(actor, OPEN), who).toBe(false);
      await h.docsOn(false);
      for (const [who, actor] of READERS) expect(await one<boolean>(actor, OPEN), `${who} after Off`).toBe(false);
    });
  });

  it('security definer, empty search path, execute for authenticated only', async () => {
    await asOwner(db, async () => {
      const [f] = await owner<{ secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean }>(
        `select p.prosecdef as secdef, p.proconfig as config,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as auth,
                has_function_privilege('service_role', p.oid, 'execute') as svc
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname = 'bills_area_open'`);
      expect(f).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false });
    });
  });
});
