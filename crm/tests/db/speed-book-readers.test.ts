import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, FIXTURE_USERS as U, type TestDb, amrAt, asOwner, claimsFor, createTestDb, resetActor, setActor } from '../helpers/db';
import {
  ACCOUNTS, ACTIVITY, ANON, BILLING, CONTACT, DEAL, FLIGHT_FACTS, HOTEL, MANAGER, MANAGER_AMD, OTHER_ENTITY, OWNER, PURCHASE,
  SALES_AMD, SALES_B, SHA, SUPER, TRANSFER, TRAVELLERS, TRIP, rid,
} from './b1-support';
import { IDENTITY, PASSPORT, VISA } from './b11-support';
import { FILE_BEGIN_SQL, FILE_FINISH_SQL, formHelpers, line } from './booking-form-support';
import { READERS, SERVICES_READER, installPreviousReaders } from './speed-book-readers-support';

/**
 * Speed work, part E (migrations 20270101000200, 0210, 0220): booking_form_get,
 * booking_panel and intake_checklist ask each permission once and read each
 * table once. Their answers must stay byte for byte the same, so every state
 * below compares the current function with its earlier body (text of the JSON,
 * or the refusal) for every kind of person. Synthetic data only; every
 * scenario rolls back.
 *
 * A later migration that changes an answer on purpose: see
 * speed-book-readers-support.ts.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = formHelpers(() => db);
const { one, owner } = h;
const LONG = 240_000;

const FLIGHT: Actor = { userId: U.movedStaff };
const VISA_DESK: Actor = { userId: U.visaJodhpur };
type Person = [name: string, actor: Actor];
/** FLIGHT gets its membership in `scenario`; everybody else is as the fixtures say. */
const PEOPLE: Person[] = [
  ['Sales owner', OWNER],
  ['other Sales, same branch', SALES_B],
  ['other Sales, other branch', SALES_AMD],
  ['Manager', MANAGER],
  ['Manager of another branch', MANAGER_AMD],
  ['Purchase', PURCHASE],
  ['Flight', FLIGHT],
  ['Visa', VISA_DESK],
  ['Accounts', ACCOUNTS],
  ['admin', SUPER],
  ['staff of another company', OTHER_ENTITY],
  ['former staff', { userId: U.formerStaff }],
  ['signed out', ANON],
  ['Sales owner without the second factor', { userId: U.salesDelhiA, aal: 'aal1' }],
  ['Sales owner with an expired session', { userId: U.salesDelhiA, amr: amrAt(30 * 86_400) }],
];

const mismatches: string[] = [];
/** Every checklist code seen in any state (a test below checks the states reach every rewritten part). */
const codesSeen = new Set<string>();
afterEach(() => {
  mismatches.length = 0;
});

/** The answer as text, or the refusal; a savepoint keeps the transaction usable. */
async function answer(fn: string, deal: string | null): Promise<string> {
  await db.exec('savepoint speed_reader');
  try {
    const [row] = await db.query<{ r: string | null }>(`select (${fn}($1::uuid))::text as r`, [deal]);
    await db.exec('release savepoint speed_reader');
    return row!.r ?? 'SQL null';
  } catch (error) {
    await db.exec('rollback to savepoint speed_reader');
    const e = error as { code?: string; message?: string };
    return `refused ${e.code}: ${(e.message ?? '').replaceAll('_previous', '')}`;
  }
}

/** The keys that differ, for a readable failure. */
function difference(now: string, before: string): string {
  const short = (v: unknown) => (JSON.stringify(v) ?? 'absent').slice(0, 300);
  try {
    const a = JSON.parse(now) as Record<string, unknown>;
    const b = JSON.parse(before) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    return keys.map((k) => `${k}: now ${short(a[k])}, before ${short(b[k])}`).join('; ') || 'same values, different text';
  } catch {
    return `now ${now.slice(0, 300)}, before ${before.slice(0, 300)}`;
  }
}

/** Compares all readers on `deal` for `people`; returns the answers of the public readers by person. */
async function same(state: string, deal: string | null = DEAL, people: Person[] = PEOPLE): Promise<Record<string, string[]>> {
  const seen: Record<string, string[]> = {};
  const check = async (person: string, fn: string) => {
    const now = await answer(fn, deal);
    const before = await answer(`${fn}_previous`, deal);
    if (now !== before) mismatches.push(`${state} | ${person} | ${fn} | ${difference(now, before)}`);
    return now;
  };
  for (const [person, actor] of people) {
    const answers: string[] = [];
    await setActor(db, actor);
    for (const fn of READERS) answers.push(await check(person, fn));
    await resetActor(db);
    // No API role may call the services reader: as the database owner, with this person's claims.
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(actor))]);
    await check(person, SERVICES_READER);
    await resetActor(db);
    const checklist = answers[2]!;
    if (checklist.startsWith('{')) for (const i of (JSON.parse(checklist) as { items: Array<{ code: string }> }).items) codesSeen.add(i.code);
    seen[person] = answers;
  }
  expect(mismatches, state).toEqual([]);
  return seen;
}

/** Runs `fn` with an extra change that is undone afterwards. */
async function withChange(change: () => Promise<unknown>, fn: () => Promise<unknown>): Promise<void> {
  await resetActor(db);
  await db.exec('savepoint speed_change');
  try {
    await change();
    await resetActor(db);
    await fn();
  } finally {
    await db.exec('rollback to savepoint speed_change');
    await resetActor(db);
  }
}

const addRole = (user: string, role: string, branch: string) =>
  owner(
    `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
     select $1, b.legal_entity_id, b.id, $2, 'active'
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
     where e.code = 'HOLIDAY_CHACHA' and b.code = $3`,
    [user, role, branch],
  );
const assign = (deal: string, user: string, kind: string) =>
  owner(
    `insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
     select id, legal_entity_id, $2, $3, $4 from public.deals where id = $1`,
    [deal, user, kind, U.adminJodhpur],
  );

/** The same state seen by people whose rights come from an assignment, a grant or a mix of roles. */
async function sameForSpecialRights(state: string, deal: string = DEAL): Promise<void> {
  const sees = (name: string, actor: Actor) => () => same(`${state}, ${name}`, deal, [[name, actor]]);
  await withChange(() => assign(deal, U.salesDelhiB, 'sales'), sees('assigned Sales', SALES_B));
  await withChange(() => assign(deal, U.movedStaff, 'flight'), sees('assigned Flight', FLIGHT));
  await withChange(() => assign(deal, U.visaJodhpur, 'visa'), sees('assigned Visa', VISA_DESK));
  await withChange(
    () => owner(
      `insert into public.access_grants (user_id, legal_entity_id, branch_id, permission_code, granted_by, reason)
       select $1, d.legal_entity_id, d.branch_id, 'deal.read_commercial', $2, 'Synthetic price grant for the test' from public.deals d where d.id = $3`,
      [U.managerDelhi, U.adminJodhpur, deal]),
    sees('Manager with the price grant', MANAGER),
  );
  await withChange(() => addRole(U.salesDelhiA, 'flight', 'JDH'), sees('Sales owner who is also Flight', OWNER));
  // A department role in a closed branch: the person's service scope is empty, not "everything".
  await withChange(async () => {
    await addRole(U.salesDelhiA, 'flight', 'AMD');
    await owner(`update public.branches set status = 'disabled' where code = 'AMD'`);
  }, sees('Sales owner with an empty service scope', OWNER));
}

/** One rolled-back transaction with the earlier bodies installed and a Flight person. */
const scenario = (fn: () => Promise<void>) =>
  asOwner(db, async () => {
    await installPreviousReaders(db);
    await addRole(U.movedStaff, 'flight', 'JDH');
    await fn();
  });

const rowVersion = async (versionId: string) =>
  (await owner<{ row_version: number }>('select row_version from public.booking_versions where id = $1', [versionId]))[0]!.row_version;
const visaTasksOn = () => owner('update public.workflow_settings set visa_passport_tasks_enabled = true where id');

describe('Book now readers answer exactly as before (speed part E)', () => {
  it('no Deal, a Deal without a booking, and the one-hotel booking from before packages', async () => {
    await scenario(async () => {
      await h.setSwitch('service_items_enabled', false);
      await same('no Deal id', null);
      await same('unknown Deal', crypto.randomUUID());
      const seen = await same('no booking, packages off');
      // The comparison is not between empty answers.
      expect(seen['Sales owner']!.every((a) => a.startsWith('{'))).toBe(true);
      expect(seen['signed out']!.every((a) => a.startsWith('refused 42501'))).toBe(true);
      expect(seen.Purchase!.slice(0, 2)).toEqual(['SQL null', 'SQL null']);
      await sameForSpecialRights('no booking');

      const hotel = await h.readyHotel();
      await same('hotel booking, draft');
      await h.setSwitch('service_items_enabled', true);
      await same('hotel booking, draft, packages on');
      await h.confirm(OWNER, hotel.versionId, hotel.hash);
      await same('hotel booking, confirmed');
    });
    await scenario(async () => {
      await h.setSwitch('service_items_enabled', true);
      await same('no booking, packages on');
      await h.openDraft(OWNER, DEAL);
      await same('empty package draft');
      await sameForSpecialRights('empty package draft');
    });
  }, LONG);

  it('a draft with every kind of gap and warning (form rules 1)', async () => {
    await scenario(async () => {
      await h.setSwitch('service_items_enabled', true);
      const draft = await h.openDraft(OWNER, DEAL);
      const v = draft.versionId;
      let rv = draft.rowVersion;
      const ids: Record<string, string> = {};
      const items: Array<[string, unknown, string]> = [
        ['hotel', HOTEL, '0'],
        ['transfer', { ...TRANSFER, date: '2026-12-22' }, '350000'],
        ['activity', { ...ACTIVITY, notes: 'Synthetic note: train tickets and visa help' }, '0'],
        ['flight', FLIGHT_FACTS, '2800000'],
        ['visa', VISA, '500000'],
        ['passport', PASSPORT, '200000'],
      ];
      for (const [type, facts, budget] of items) {
        const added = await h.addItem(OWNER, v, rv, type, facts, budget);
        rv = added.rowVersion;
        ids[type] = added.itemId;
      }
      await same('services without travellers, trip or customer');

      // The child has no age yet.
      rv = (await h.saveTravellers(OWNER, DEAL, rv, [...TRAVELLERS.slice(0, 3), { ...TRAVELLERS[3]!, ageYears: undefined }])).rowVersion;
      rv = (await h.saveContacts(OWNER, v, rv, { ...CONTACT, contactConfirmed: false, bookingFor: 'business' })).rowVersion;
      await h.propose(OWNER, DEAL, 0, BILLING);
      rv = (await h.saveTrip(OWNER, v, rv, { ...TRIP, scope: 'international' })).rowVersion;
      rv = (await h.saveParticipation(OWNER, ids.hotel!, v, rv, [1, 2])).rowVersion;
      rv = (await h.saveParticipation(OWNER, ids.flight!, v, rv, [1, 2, 3, 4])).rowVersion;
      rv = (await h.saveParticipation(OWNER, ids.visa!, v, rv, [1])).rowVersion;
      rv = (await h.saveParticipation(OWNER, ids.passport!, v, rv, [4])).rowVersion;
      // Values from Bitrix nobody checked: two that count, one that does not.
      for (const [field, state] of [['trip.start', 'from_bitrix'], ['contacts.mobile', 'kept'], ['contacts.email', 'changed']]) {
        await owner(
          `insert into public.prefill_marks (legal_entity_id, target_kind, target_id, field_code, source_object, state, applied_by)
           select legal_entity_id, 'booking_version', id, $2, 'deal', $3, $4 from public.booking_versions where id = $1
           on conflict (target_kind, target_id, field_code) do update set state = excluded.state`,
          [v, field, state, U.salesDelhiA]);
      }
      await same('travellers, trip and customer, still many gaps');
      await sameForSpecialRights('many gaps');

      // Passport: ends before the trip (1), not typed (2), no identity row at all (3), complete (4).
      await h.saveIdentity(OWNER, DEAL, 1, 0, { ...IDENTITY, passportExpiry: '2026-12-01' });
      await h.saveIdentity(OWNER, DEAL, 2, 0, { dateOfBirth: '1990-01-01', nationality: 'Indian', passportNumber: null, passportExpiry: null });
      await h.saveIdentity(OWNER, DEAL, 4, 0, { ...IDENTITY, dateOfBirth: '2017-05-17', passportNumber: 'SYNPASS4' });
      await h.storeIdProof(OWNER, DEAL, 1);
      rv = await rowVersion(v);
      rv = (await h.saveCommercials(OWNER, v, rv, null, null, '5000000')).rowVersion;
      await h.savePlan(OWNER, v, rv, [{ seq: 1, label: 'Full', amountPaise: '4000000', dueDate: '2026-11-01' }]);
      await h.storeEvidence(OWNER, v);
      await same('identities, prices that do not add up, evidence');
      await sameForSpecialRights('identities');
      await withChange(visaTasksOn, () => same('visa tasks switched on'));
      await withChange(() => owner(`update public.deal_travellers set full_name = ' ' where deal_id = $1 and seq = 2`, [DEAL]),
        () => same('a traveller without a name'));
      await withChange(() => h.setSwitch('service_items_enabled', false), () => same('package draft, packages switched off'));
    });
  }, LONG);

  it('booking form drafts (form rules 2), a fare screenshot, and the confirmed booking', async () => {
    await scenario(async () => {
      const r = await h.readyForm(OWNER, DEAL);
      expect(r.issues).toEqual([]);
      await same('booking form, ready');
      const flight = await h.saveService(OWNER, r.versionId, await rowVersion(r.versionId), { type: 'flight', facts: FLIGHT_FACTS, participants: [1, 2, 3, 4] });
      const shot = await h.saveService(OWNER, r.versionId, flight.rowVersion,
        { type: 'flight', facts: { segments: [], passengers: 1, entryMode: 'screenshot' }, participants: [1] });
      await same('booking form, flight screenshot missing');
      const begun = await one<{ fileId: string; objectPath: string }>(OWNER, FILE_BEGIN_SQL, [shot.itemId, r.versionId, 'flight_screenshot',
        JSON.stringify({ fileName: 'fare-quote.png', mime: 'image/png', sizeBytes: 2048, sha256: SHA }), rid()]);
      await owner(`insert into storage.objects (bucket_id, name, metadata) values ('service-item-files', $1, jsonb_build_object('size', 2048::bigint))`,
        [begun.objectPath]);
      await one(OWNER, FILE_FINISH_SQL, [begun.fileId, true]);
      const ready = await h.readiness(OWNER, r.versionId);
      expect(ready.issues).toEqual([]);
      await same('booking form, hotel and two flights');
      await sameForSpecialRights('booking form');
      await h.confirm(OWNER, r.versionId, ready.contentHash);
      await same('booking form, confirmed');
      await sameForSpecialRights('booking form, confirmed');
    });
  }, LONG);

  it('a package from ready to confirmed, returned by Accounts, revised and confirmed again', async () => {
    await scenario(async () => {
      const p = await h.readyPackage();
      await same('package, ready');
      await h.confirm(OWNER, p.versionId, p.hash);
      await same('package, confirmed');
      await one(ACCOUNTS, 'select public.accounts_review_return($1, $2, $3) as r', [p.versionId, 'Synthetic return: the check-out date is wrong', rid()]);
      const returned = await same('package, returned by Accounts');
      expect(JSON.parse(returned['Sales owner']![1]!)).toMatchObject({ canRevise: true, accountsReview: { status: 'returned' } });
      await sameForSpecialRights('package, returned');
      await withChange(() => owner('update public.accounts_booking_reviews set reason_shared_with_sales = false where booking_version_id = $1', [p.versionId]),
        () => same('package, returned, reason hidden from Sales'));

      const revision = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_open_revision($1) as r', [p.versionId]);
      await same('revision, nothing changed');
      const saveHotel = async (facts: unknown, budget: string) =>
        one(OWNER, 'select public.service_item_save($1, $2, $3, $4::jsonb, $5::bigint) as r',
          [p.items.hotel!.itemId, revision.versionId, await rowVersion(revision.versionId), JSON.stringify(facts), budget]);
      const classify = async (kind: string) =>
        one(OWNER, 'select public.booking_classify_revision($1, $2, $3) as r', [revision.versionId, await rowVersion(revision.versionId), kind]);
      await saveHotel(HOTEL, '4600000');
      await same('revision, budget changed, not classified');
      await classify('internal_only');
      await same('revision, internal change');
      await saveHotel({ ...HOTEL, checkOut: '2026-12-14' }, '4600000');
      await same('revision, date changed, class out of date');
      await classify('customer_material');
      const open = await same('revision, customer change without an acceptance');
      expect(JSON.parse(open['Sales owner']![1]!)).toMatchObject({ revision: { versionId: revision.versionId, changeClass: 'customer_material' } });
      await sameForSpecialRights('open revision');
      await h.storeEvidence(OWNER, revision.versionId, 'acceptance_message', 'd'.repeat(64));
      const ready = await h.readiness(OWNER, revision.versionId);
      expect(ready.issues).toEqual([]);
      await same('revision, ready');
      await h.confirm(OWNER, revision.versionId, ready.contentHash);
      await same('revision, confirmed');
    });
  }, LONG);

  it('a booking made from an accepted quotation, then changed', async () => {
    await scenario(async () => {
      const v = await bookingFromQuotation();
      await same('from a quotation');
      // 2 x 15,500 + 9,000 rupees: not the accepted 39,000.
      await h.savePrices(OWNER, v, await rowVersion(v), [line('adult', 2, '1200000', '350000', '1550000'),
        line('child_bed', 1, '700000', '200000', '900000'), line('child_no_bed', 0), line('infant', 1, '0', '0', '0')]);
      await same('from a quotation, another total');
      await sameForSpecialRights('from a quotation');
      await h.storeEvidence(OWNER, v);
      await same('from a quotation, accepted again');
    });
  }, LONG);

  it('a Deal from Bitrix: won, an earlier stage, lost, removed, and the ID copy switch', async () => {
    await scenario(async () => {
      await h.setSwitch('service_items_enabled', true);
      const deal = await h.insertRealDeal('UC_AD0SLH');
      await same('imported Deal without a booking', deal);
      const d = await h.openDraft(OWNER, deal);
      await h.saveTravellers(OWNER, deal, d.rowVersion, TRAVELLERS.slice(0, 2));
      await h.storeIdProof(OWNER, deal, 1);
      const seen = await same('imported Deal, won', deal);
      expect(JSON.parse(seen['Sales owner']![0]!)).toMatchObject({
        bitrixDealHref: 'https://synthetic-portal.example.test/crm/deal/details/990001/', idProofCopyApplies: false });
      await sameForSpecialRights('imported Deal', deal);
      const stage = (id: string) => () => owner('update public.deals set source_stage_id = $2 where id = $1', [deal, id]);
      await withChange(stage('C7:NEW'), () => same('imported Deal, stage before won', deal));
      await withChange(stage('LOSE'), () => same('imported Deal, lost', deal));
      const removed = () => owner(`update public.deals set removed_at = now(), removed_reason = 'stage_not_eligible' where id = $1`, [deal]);
      await withChange(removed, () => same('imported Deal, removed', deal));
      const copyOn = () => owner(`update public.integration_intake_config set bitrix_id_proof_copy = true where portal_member_id = 'SYNTHETIC_MEMBER_0001'`);
      await withChange(copyOn, async () => {
        const on = await same('imported Deal, ID copy on', deal);
        expect(JSON.parse(on['Sales owner']![0]!)).toMatchObject({ idProofCopyApplies: true });
        await removed();
        await same('imported Deal, ID copy on, removed', deal);
      });
    });
  }, LONG);

  it('the states above reach every part of the checklist that was rewritten', () => {
    expect([
      'stage_not_confirmed', 'no_services', 'contact_missing', 'billing_missing', 'trip_missing', 'acceptance_missing', 'no_changes',
      'revision_class_missing', 'traveller_missing', 'traveller_name_incomplete', 'child_age_missing', 'id_proof_missing', 'id_proof_missing_child',
      'prefill_unchecked', 'quote_acceptance_stale', 'participation_missing', 'identity_missing', 'selling_total_missing', 'plan_missing',
      'plan_total_mismatch', 'flight_screenshot_missing', 'dates_outside_trip', 'budget_missing', 'participation_count_mismatch',
      'passport_details_later', 'passport_expiry_before_trip_end', 'visa_waiting_for_launch', 'billing_unverified', 'visa_mentioned',
    ].filter((code) => !codesSeen.has(code))).toEqual([]);
  });
});

describe('the readers keep their attributes and grants', () => {
  it('security definer, empty search path, stable, one owner; signed-in people only; the helper is closed to the API', async () => {
    const rows = await db.query<{ name: string; definer: boolean; volatility: string; config: string; lang: string; same_owner: boolean;
      signed_in: boolean; anon: boolean; service: boolean }>(
      `select n.nspname || '.' || p.proname as name, p.prosecdef as definer, p.provolatile::text as volatility,
              array_to_string(p.proconfig, ',') as config, l.lanname::text as lang,
              p.proowner = (select o.proowner from pg_proc o where o.oid = 'authz.can_read_booking(uuid)'::regprocedure) as same_owner,
              has_function_privilege('authenticated', p.oid, 'execute') as signed_in, has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('service_role', p.oid, 'execute') as service
       from pg_proc p join pg_language l on l.oid = p.prolang join pg_namespace n on n.oid = p.pronamespace
       where p.oid in ('public.booking_form_get(uuid)'::regprocedure, 'public.booking_panel(uuid)'::regprocedure, 'public.intake_checklist(uuid)'::regprocedure,
         'authz.deal_services_json(uuid)'::regprocedure, 'authz.deal_services_rows(uuid, text[])'::regprocedure)`);
    expect(rows).toHaveLength(5);
    for (const r of rows) {
      expect(r, r.name).toMatchObject({ definer: true, volatility: 's', config: 'search_path=""', lang: 'plpgsql', same_owner: true,
        signed_in: r.name.startsWith('public.'), anon: false });
    }
    expect(rows.find((r) => r.name === 'authz.deal_services_rows')!.service).toBe(false);
  });

  it('asks each permission at one place per reader, never once per service or traveller', async () => {
    const source = async (fn: string) =>
      (await db.query<{ src: string }>('select prosrc as src from pg_proc where oid = $1::regprocedure', [fn]))[0]!.src.replace(/--.*$/gm, '');
    const times = (src: string, rule: string) => src.split(`${rule}(`).length - 1;
    const form = await source('public.booking_form_get(uuid)');
    for (const rule of ['authz.session_ok', 'authz.can_edit_booking_draft', 'authz.can_read_deal_commercial', 'authz.id_proof_can_edit']) {
      expect(times(form, rule), `booking_form_get ${rule}`).toBe(1);
    }
    const panel = await source('public.booking_panel(uuid)');
    for (const rule of ['authz.session_ok', 'authz.can_read_booking', 'authz.can_edit_booking_draft', 'authz.can_confirm_booking', 'authz.can_read_booking_evidence',
      'authz.deal_services_scope', 'authz.revision_changed_fields']) {
      expect(times(panel, rule), `booking_panel ${rule}`).toBe(1);
    }
    const checklist = await source('public.intake_checklist(uuid)');
    for (const rule of ['authz.can_read_service_rows', 'authz.can_read_deal_commercial', 'authz.revision_changed_fields', 'authz.booking_quote_change']) {
      expect(times(checklist, rule), `intake_checklist ${rule}`).toBe(1);
    }
  });
});

/** A draft converted from an accepted quotation (as in booking-form-conversion.test.ts): 2 adults, 1 child, 1 infant, 39,000 rupees. */
async function bookingFromQuotation(): Promise<string> {
  type RV = { rowVersion: number };
  // Dated from today: a quotation cannot be sent for a past trip.
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const [start, end] = [day(60), day(63)];
  await h.setSwitch('service_items_enabled', true);
  const created = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.quotation_create($1, $2, $3, $4) as r',
    ['deal', DEAL, 'Synthetic quotation', rid()]);
  const v = created.versionId;
  let rv = (await one<RV>(OWNER, 'select public.quotation_version_save($1, $2, $3::jsonb) as r', [v, created.rowVersion, JSON.stringify({
    destination: 'Synthetic City', scope: 'domestic', start, end, adults: 2, childrenWithBed: 1, childrenNoBed: 0, infants: 1 })])).rowVersion;
  rv = (await one<RV>(OWNER, 'select public.quotation_tiers_save($1, $2, $3::jsonb) as r', [v, rv, JSON.stringify([{ tierKey: 'quoted', label: 'Deluxe' }])])).rowVersion;
  const hotel = await one<RV & { itemId: string }>(OWNER, 'select public.quotation_item_add($1, $2, $3, $4, $5::jsonb) as r',
    [v, rv, 'hotel', null, JSON.stringify({ ...HOTEL, checkIn: start, checkOut: end })]);
  const transfer = await one<RV & { itemId: string }>(OWNER, 'select public.quotation_item_add($1, $2, $3, $4, $5::jsonb) as r',
    [v, hotel.rowVersion, 'transfer', null, JSON.stringify({ ...TRANSFER, date: start })]);
  rv = (await one<RV>(OWNER, 'select public.quotation_contacts_save($1, $2, $3::jsonb) as r',
    [v, transfer.rowVersion, JSON.stringify({ contactName: 'Synthetic Contact', mobile: null, email: 'contact@example.test', companyName: null })])).rowVersion;
  rv = (await one<RV>(OWNER, 'select public.quotation_lines_save($1, $2, $3::jsonb) as r', [v, rv, JSON.stringify([
    { lineNo: 1, optionKey: 'common', itemId: hotel.itemId, categoryKey: 'hotels', description: 'Deluxe room with breakfast',
      unitKind: 'room_night', units: 2, periods: 3, unitSellPaise: '600000', unitCostPaise: '450050' },
    { lineNo: 2, optionKey: 'common', itemId: transfer.itemId, categoryKey: 'transfers', description: 'Airport to hotel by sedan',
      unitKind: 'trip', units: 1, periods: 1, unitSellPaise: '300000', unitCostPaise: null },
  ])])).rowVersion;
  rv = (await one<RV>(OWNER, 'select public.quotation_total_save($1, $2, $3, $4::bigint, $5) as r', [v, rv, 'quoted', '3900000', true])).rowVersion;
  const ready = await one<{ contentHash: string }>(OWNER, 'select public.quotation_mark_ready($1, $2) as r', [v, rv]);
  await one(OWNER, 'select public.quotation_mark_sent($1, $2, $3, $4) as r', [v, ready.contentHash, 'whatsapp', rid()]);
  const ev = await one<{ evidenceId: string; objectPath: string }>(OWNER, 'select public.quotation_evidence_begin($1, $2, $3, $4, $5, $6) as r',
    [v, 'acceptance_message', 'acceptance.png', 'image/png', 2048, 'c'.repeat(64)]);
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('quotation-evidence', $1, jsonb_build_object('size', 2048::bigint))`,
    [ev.objectPath]);
  await one(OWNER, 'select public.quotation_evidence_finish($1, true) as r', [ev.evidenceId]);
  await one(OWNER, 'select public.quotation_accept($1, $2, $3, $4, $5) as r', [v, ready.contentHash, ev.evidenceId, 'quoted', rid()]);
  return (await one<{ bookingVersionId: string }>(OWNER, 'select public.quotation_convert_to_booking($1, $2, $3) as r',
    [v, ready.contentHash, rid()])).bookingVersionId;
}
