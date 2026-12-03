import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_EMAILS, FIXTURE_USERS } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, type SignedIn } from '../helpers/real-stack';

/**
 * Phone search through the REAL Data API (PostgREST + row-level security +
 * aal2 sessions), migration 20261211000200_phone_search (contract
 * phone-search-contract.md sections 4.3 to 4.5 and 10). Policy coverage per
 * role, the hourly limit, volume and plans live in tests/db/phone-search*.test.ts
 * (which also run against real Postgres in CI); this file proves the wiring:
 * grants, the rpc as a POST with the number in the body only, the fixed error
 * words and hint as PostgREST hands them to the server, no Data API read of the
 * count log, and the switch.
 *
 * One synthetic Deal (BX-7590001) with a synthetic booking contact is added and
 * removed again; the switch is put back to Off (throwaway stack, synthetic data).
 */

const env = resolveRealStackEnv();
const stack = env ? createRealStack(env) : null;
const dbUrl = process.env.TEST_DATABASE_URL?.trim() ?? '';
const SOURCE_DEAL = 7_590_001;
const PORTAL = 'synthetic-portal.example.test';
const MOBILE = '9000000301';

describe.skipIf(!stack || !dbUrl)('crm_search_phone through the Data API (real stack)', () => {
  let db: pg.Client;
  let sales: SignedIn;
  let purchase: SignedIn;
  let dealId: string;
  let switchWas = false;

  const setSwitch = async (on: boolean) => {
    await db.query('begin');
    await db.query(`select set_config('tripnavigate.change_reason', 'phone-search.real.test.ts: synthetic switch for the run', true)`);
    await db.query('update public.workflow_settings set phone_search = $1 where id', [on]);
    await db.query('commit');
  };

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(dbUrl).hostname)) throw new Error('local database only');
    db = new pg.Client({ connectionString: dbUrl });
    await db.connect();
    switchWas = (await db.query<{ on: boolean }>('select phone_search as on from public.workflow_settings where id')).rows[0]!.on;
    await db.query('delete from public.phone_search_log where user_id = any ($1::uuid[])',
      [[FIXTURE_USERS.salesDelhiA, FIXTURE_USERS.purchaseJodhpur]]);
    const { rows } = await db.query<{ id: string }>(
      `with inbox as (
         insert into public.integration_inbox (portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status,
                                               next_attempt_at, processed_at, origin, source_object)
         values ('SYNTHETIC_MEMBER_0001', 'ONCRMDEALADD', $1::bigint, 1790000000 + $1::bigint,
                 encode(sha256(convert_to('phone-search-real-' || $1::bigint || '-' || gen_random_uuid(), 'UTF8')), 'hex'),
                 'processed', null, now(), 'event', 'deal')
         returning id
       )
       insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic,
         source_system, source_portal, source_deal_id, source_stage_id, source_category_id, source_created_at,
         source_modified_at, last_synced_at, last_verified_at, intake_inbox_id, source_assigned_by_id)
       select b.legal_entity_id, b.id, 'BX-' || $1::bigint, 'Synthetic phone search real deal', $2::uuid, false,
              'bitrix', $3::text, $1::bigint, 'C7:NEW', 7, now() - interval '1 day', now(), now(), now(), i.id, 1
       from inbox i
       join public.legal_entities e on e.code = 'HOLIDAY_CHACHA'
       join public.branches b on b.legal_entity_id = e.id and b.code = 'DEL'
       returning id`,
      [SOURCE_DEAL, FIXTURE_USERS.salesDelhiA, PORTAL],
    );
    dealId = rows[0]!.id;
    const version = await db.query<{ id: string }>(
      `insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, created_by)
       select d.id, d.legal_entity_id, d.branch_id, 1, d.owner_user_id from public.deals d where d.id = $1 returning id`,
      [dealId],
    );
    await db.query(
      `insert into public.booking_version_contacts (booking_version_id, legal_entity_id, deal_id, contact_name, mobile, booking_for, updated_by)
       select v.id, v.legal_entity_id, v.deal_id, 'Synthetic Contact', $2, 'individual', v.created_by from public.booking_versions v where v.id = $1`,
      [version.rows[0]!.id, MOBILE],
    );
    await setSwitch(true);
    sales = await stack!.signInAal2(FIXTURE_EMAILS.salesDelhiA, FIXTURE_USERS.salesDelhiA);
    purchase = await stack!.signInAal2(FIXTURE_EMAILS.purchaseJodhpur, FIXTURE_USERS.purchaseJodhpur);
  });

  afterAll(async () => {
    await stack?.cleanup();
    if (!db) return;
    await setSwitch(switchWas);
    await db.query('delete from public.phone_search_log where user_id = any ($1::uuid[])',
      [[FIXTURE_USERS.salesDelhiA, FIXTURE_USERS.purchaseJodhpur]]);
    if (dealId) {
      await db.query('delete from public.booking_version_contacts where deal_id = $1', [dealId]);
      await db.query('delete from public.booking_versions where deal_id = $1', [dealId]);
      await db.query('delete from public.deals where id = $1', [dealId]);
    }
    await db.query(`delete from public.integration_inbox where source_object = 'deal' and source_deal_id = $1::bigint`, [SOURCE_DEAL]);
    await db.end();
  });

  const phone = (s: { client: SignedIn['client'] }, p_phone: string, p_kind = 'all') =>
    s.client.rpc('crm_search_phone', { p_phone, p_kind, p_limit: 20 });

  it('Sales finds the own Deal by a formatted number; the reply carries ids and references only', async () => {
    const { data, error } = await phone(sales, '+91 90000-00301');
    expect(error).toBeNull();
    expect(data).toEqual({
      status: 'ok', deals: [{ id: dealId, reference: `BX-${SOURCE_DEAL}` }], leads: [], dealsMore: false, leadsMore: false,
      leadLookup: true, remaining: 29,
    });
    expect(JSON.stringify(data)).not.toContain(MOBILE);
    const listed = await sales.client.from('deals').select('id').eq('id', dealId);
    expect(listed.data).toEqual([{ id: dealId }]);
  });

  it('Purchase (not assigned) finds nothing and gets no Lead look-up', async () => {
    const { data, error } = await phone(purchase, MOBILE);
    expect(error).toBeNull();
    expect(data).toMatchObject({ status: 'ok', deals: [], leads: [], leadLookup: false });
  });

  it('a part of a number is refused with the fixed words and hint phone, never the input', async () => {
    const { data, error } = await phone(sales, '90000');
    expect(data).toBeNull();
    expect(error).toMatchObject({ code: '22023', message: 'invalid_input', hint: 'phone' });
    expect(JSON.stringify(error)).not.toContain('90000');
    const kind = await phone(sales, MOBILE, 'everything');
    expect(kind.error).toMatchObject({ code: '22023', message: 'invalid_input', hint: 'kind' });
  });

  it('anonymous cannot run it; nobody reads the count log through the Data API', async () => {
    const anon = await stack!.anon().rpc('crm_search_phone', { p_phone: MOBILE, p_kind: 'all', p_limit: 20 });
    expect(anon.data).toBeNull();
    expect(anon.error?.code).toBe('42501');
    const log = await sales.client.from('phone_search_log').select('*');
    expect(log.data ?? []).toEqual([]);
    expect(log.error?.code).toBe('42501');
  });

  it('the switch read follows the switch; switched off the search is a reply, not an error', async () => {
    expect((await sales.client.rpc('phone_search_enabled')).data).toBe(true);
    await setSwitch(false);
    expect((await sales.client.rpc('phone_search_enabled')).data).toBe(false);
    const { data, error } = await phone(sales, MOBILE);
    expect(error).toBeNull();
    expect(data).toEqual({ status: 'switched_off' });
    await setSwitch(true);
  });
});
