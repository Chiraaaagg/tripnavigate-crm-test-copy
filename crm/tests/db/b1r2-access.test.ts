import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { FLIGHT, SELLING, SQL, VISA_DESK } from './acc-support';
import { ACC, DEAL, HOTEL, HOTEL_ITEM, type Item, NEW_SELLING, OWNER, PURCHASE, REASON, SQLB, VISA_ITEM, rid, sha } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { TRAVELLERS } from './b1-support';
import { VISA_CLAIM_SQL } from './b11-support';
import { screenshotFlight } from './flight-support';
import { SQL as VSQL } from './visa-e-support';

/**
 * Batch 1 release 2, access and catalogue: who may touch the stored accepted
 * passengers, which functions write passenger data, which columns a restore
 * covers, what the desks can read while a draft is open, and what the history
 * may hold. Synthetic data only; every case runs in a rolled-back transaction.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one } = h;

const TABLE = 'authz.booking_draft_passenger_images';
const API_ROLES = ['anon', 'authenticated', 'service_role'];
const NEW_FUNCTIONS = [
  'authz.booking_draft_passenger_images_guard()',
  'authz.draft_passenger_image_take(public.booking_versions, integer)',
  'authz.draft_passengers_settle(uuid, text)',
  'authz.draft_passenger_images_sweep()',
  'authz.traveller_identity_current(uuid, integer)',
  'authz.traveller_identity_write(uuid, integer, integer, jsonb, text, text)',
  'authz.draft_view_allowed(uuid)',
  'authz.id_proof_counts_in_draft(public.traveller_id_proofs)',
  'authz.accepted_passengers(uuid)',
];
/** The two commands that also take the name the form showed: signed-in staff only, as the ones without it. */
const NEW_COMMANDS = [
  'public.traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text, text)',
  'public.traveller_identity_save(uuid, integer, integer, jsonb, text)',
];
const WRITERS = [
  'authz.draft_passengers_settle', 'authz.traveller_age_sync', 'authz.traveller_id_proofs_detach', 'authz.traveller_identity_write',
  'public.deal_traveller_name_fill', 'public.deal_travellers_save', 'public.traveller_id_proof_begin', 'public.traveller_id_proof_finish',
  'public.traveller_id_proof_remove',
];
const COLUMNS: Record<string, string[]> = {
  deal_travellers: ['id', 'deal_id', 'legal_entity_id', 'seq', 'full_name', 'traveller_type', 'created_at', 'updated_at', 'age_years',
    'special_needs', 'special_requests'],
  traveller_identities: ['traveller_id', 'deal_id', 'legal_entity_id', 'date_of_birth', 'nationality', 'passport_number', 'passport_expiry',
    'row_version', 'updated_by', 'created_at', 'updated_at', 'date_of_marriage', 'phone', 'email', 'extra_phones'],
};

const BEGIN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r';
const FINISH = 'select public.traveller_id_proof_finish($1, $2) as r';
const DISCARD = 'select public.booking_discard_draft($1, $2) as r';
const RENAMED = 'Synthetic Person Renamed';
const ADDED = 'Synthetic Person Added';
const DRAFT_NUMBER = 'SYNPASS88';
const DESK_NUMBER = 'SYNPASS77';
const TIMEOUT = 60_000;
const SMALL_STAY = { adults: 2, children: 0 };
const SMALL_HOTEL: Item = { ...HOTEL_ITEM, facts: { ...HOTEL, ...SMALL_STAY } };
const FLIGHT_ITEM: Item = { type: 'flight', facts: screenshotFlight(2), participants: [1, 2, 3, 4], budget: '2800000' };

type Kind = 'fix' | 'change';
const KINDS: Kind[] = ['fix', 'change'];
type Draft = { kind: Kind; versionId: string; changeId: string; hotelTask: string; visaTask: string; hotelItem: string; draftFiles: string[] };

async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  await resetActor(db);
  return h.owner<T>(text, params);
}
const rv = async (d: { versionId: string }) => {
  await resetActor(db);
  return h.versionRv(d.versionId);
};
async function attach(seq: number): Promise<string> {
  const begun = await one<{ fileId: string; objectPath: string }>(OWNER, BEGIN, [DEAL, seq, rid(), 'id-file.jpg', 'image/jpeg', 2048, sha()]);
  await sql(`insert into storage.objects (bucket_id, name, metadata) values ('traveller-id-proofs', $1, jsonb_build_object('size', 2048::bigint))`,
    [begun.objectPath]);
  expect(await one(OWNER, FINISH, [begun.fileId, true])).toMatchObject({ status: 'stored' });
  return begun.fileId;
}
const passport = (number: string) => JSON.stringify({ dateOfBirth: '1990-05-17', nationality: 'Indian', passportNumber: number,
  passportExpiry: '2030-01-31' });

/** An open draft with passenger 1 renamed, 2 edited, 3 removed and 5 added, a file for each present one, and entries by Sales and the desk. */
async function editedDraft(kind: Kind, items: Item[] = [SMALL_HOTEL, VISA_ITEM, FLIGHT_ITEM]): Promise<Draft> {
  await h.addFlightPeople();
  const b = await h.approvedDeal(items);
  await h.addRole(VISA_DESK.userId!, 'visa');
  const visaTask = h.taskOf(b, 'visa');
  const hotelTask = h.taskOf(b, 'hotel');
  await one(VISA_DESK, VISA_CLAIM_SQL, [visaTask]);
  let versionId: string;
  let changeId = '';
  if (kind === 'fix') {
    await one(PURCHASE, SQL.purchaseClaim, [hotelTask]);
    await one(ACC, SQL.reviewReturn, [b.versionId, REASON, rid()]);
    versionId = (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId])).versionId;
  } else {
    await h.supplierBooked(hotelTask);
    changeId = (await h.requestChange({ itemIds: b.itemIds })).changeRequestId;
    versionId = (await h.openChange(changeId)).versionId;
  }
  await h.saveTravellers(OWNER, DEAL, await rv({ versionId }), [
    { ...TRAVELLERS[0]!, fullName: RENAMED }, { ...TRAVELLERS[1]!, specialNeeds: 'Synthetic: aisle seat' }, TRAVELLERS[3]!,
    { fullName: ADDED, type: 'adult', seq: 5 }]);
  const draftFiles = [await attach(1), await attach(2), await attach(5)];
  const [row] = await sql<{ v: number }>(`select x.row_version as v from public.traveller_identities x join public.deal_travellers t on t.id = x.traveller_id
    where t.deal_id = $1 and t.seq = 1`, [DEAL]);
  await one(OWNER, VSQL.identity, [DEAL, 1, row?.v ?? 0, passport(DRAFT_NUMBER)]);
  await one(VISA_DESK, VSQL.identity, [DEAL, 2, 1, passport(DESK_NUMBER)]);
  return { kind, versionId, changeId, hotelTask, visaTask, hotelItem: b.itemIds[0]!, draftFiles };
}
async function giveUp(d: Draft): Promise<void> {
  if (d.kind === 'fix') await one(OWNER, DISCARD, [d.versionId, await rv(d)]);
  else {
    await resetActor(db);
    await h.withdraw(d.changeId, OWNER);
  }
}
async function submit(d: Draft): Promise<void> {
  if (d.kind === 'fix') {
    await one(OWNER, SQL.classify, [d.versionId, await rv(d), 'customer_material']);
    await h.storeEvidence(OWNER, d.versionId, 'acceptance_message', sha());
    const ready = await h.readiness(OWNER, d.versionId);
    expect(ready.issues, 'fix ready to submit').toEqual([]);
    await h.confirm(OWNER, d.versionId, ready.contentHash);
    return;
  }
  await h.newTotal(d.versionId, await h.editHotel(d.hotelItem, d.versionId, await rv(d), { ...SMALL_STAY, roomType: 'Synthetic Suite' }));
  const [changed] = await sql<{ ids: string[] }>('select authz.cr_changed_item_ids($1) as ids', [d.versionId]);
  await h.submitChange(d.changeId, changed!.ids);
  await h.decideChange(d.changeId, 'approve');
  await resetActor(db);
  for (const r of await h.reconfirmations(d.changeId)) await h.recordReconfirm(r.id, r.task_id, { newRatePaise: '12000000' });
}

describe('the stored accepted passengers', () => {
  it('are closed to every API role, and row security is on', async () => {
    const rights = await sql(`select r.role, p.privilege from unnest($1::text[]) r(role)
      cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(privilege)
      where has_table_privilege(r.role, $2, p.privilege)`, [API_ROLES, TABLE]);
    expect(rights).toEqual([]);
    expect(await sql('select relrowsecurity as on from pg_class where oid = $1::regclass', [TABLE])).toEqual([{ on: true }]);
  });

  it('have functions that no API role may run', async () => {
    const found = await sql<{ f: string; exists: boolean }>('select f, to_regprocedure(f) is not null as exists from unnest($1::text[]) f', [NEW_FUNCTIONS]);
    expect(found.filter((f) => !f.exists)).toEqual([]);
    expect(await sql(`select r.role, f from unnest($1::text[]) r(role) cross join unnest($2::text[]) f
      where has_function_privilege(r.role, f::regprocedure, 'EXECUTE')`, [API_ROLES, NEW_FUNCTIONS])).toEqual([]);
  });

  it('are reached through two new commands, which signed-in staff alone may run', async () => {
    expect(await sql(`select f, r.role from unnest($1::text[]) f cross join unnest($2::text[]) r(role)
      where has_function_privilege(r.role, f::regprocedure, 'EXECUTE') order by 1`, [NEW_COMMANDS, API_ROLES]))
      .toEqual(NEW_COMMANDS.map((f) => ({ f, role: 'authenticated' })));
    expect(await sql(`select p.oid::regprocedure::text as f from pg_proc p
      where p.oid = any($1::regprocedure[]::oid[]) and (not p.prosecdef or p.pronargdefaults > 0 or p.proconfig is distinct from array['search_path=""'])`,
    [NEW_COMMANDS])).toEqual([]);
  });

  it('cannot be read by a desk while a draft holds them', async () => {
    await asOwner(db, async () => {
      await editedDraft('fix', [SMALL_HOTEL, VISA_ITEM]);
      expect((await sql(`select 1 from ${TABLE} where deal_id = $1`, [DEAL])).length).toBeGreaterThan(0);
      for (const actor of [VISA_DESK, PURCHASE, ACC, OWNER]) {
        expect(await h.attempt(actor, `select to_jsonb(m) as r from ${TABLE} m`, [])).toMatchObject({ ok: false, code: '42501' });
      }
    });
  }, TIMEOUT);
});

describe('the catalogue', () => {
  it('passenger rows, passport rows and ID files are written by the decided functions only', async () => {
    // Comments are taken out first, so a table named in a comment does not count.
    const writers = await sql<{ f: string }>(`select distinct n.nspname || '.' || p.proname as f
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'authz') and p.prokind in ('f', 'p')
        and regexp_replace(p.prosrc, '--[^\\n]*', '', 'g')
          ~* '(insert\\s+into|update|delete\\s+from|merge\\s+into)\\s+(only\\s+)?public\\.(deal_travellers|traveller_identities|traveller_id_proofs)\\M'
      order by 1`);
    expect(writers.map((w) => w.f).sort()).toEqual([...WRITERS].sort());
  });

  it.each(Object.keys(COLUMNS))('%s has exactly the columns a restore names', async (table) => {
    const columns = await sql<{ c: string }>(`select column_name::text as c from information_schema.columns
      where table_schema = 'public' and table_name = $1`, [table]);
    expect(columns.map((c) => c.c).sort()).toEqual([...COLUMNS[table]!].sort());
  });
});

describe.each(KINDS)('what the desks read during an open %s', (kind) => {
  it('no name, passport number or ID file of the draft, and no selling amount', async () => {
    await asOwner(db, async () => {
      const d = await editedDraft(kind);
      if (kind === 'change') await h.newTotal(d.versionId, await rv(d));
      const reads: Array<{ who: string; actor: Actor; read: string; text: string; params: unknown[]; own: boolean }> = [];
      for (const [who, actor] of [['Purchase', PURCHASE], ['Flight', FLIGHT], ['Visa', VISA_DESK]] as Array<[string, Actor]>) {
        const add = (read: string, param: string, own: boolean) =>
          reads.push({ who, actor, read, text: `select public.${read}($1) as r`, params: [param], own });
        add('purchase_workspace', d.hotelTask, who === 'Purchase');
        add('flight_workspace', DEAL, who === 'Flight');
        add('visa_workspace', d.visaTask, who === 'Visa');
        for (const [task, own] of [[d.hotelTask, 'Purchase'], [d.visaTask, 'Visa']] as const) add('traveller_id_proofs_for_task', task, who === own);
        add('traveller_id_proofs_for_deal', DEAL, who === 'Visa');
        add('deal_documents_list', DEAL, who === 'Visa');
      }
      for (const r of reads) {
        const label = `${r.who}: ${r.read}`;
        const answer = await h.attempt<unknown>(r.actor, r.text, r.params);
        // Each desk gets an answer to the reads of its own work; the others may be refused or empty.
        if (r.own) expect(answer.ok && answer.value !== null, label).toBe(true);
        if (!answer.ok) continue;
        const said = JSON.stringify(answer.value) ?? '';
        for (const needle of [RENAMED, ADDED, DRAFT_NUMBER, ...d.draftFiles]) expect(said.includes(needle), `${label}: ${needle}`).toBe(false);
        h.expectNoAmountIn(answer.value, [SELLING, NEW_SELLING], label);
      }
    });
  }, TIMEOUT);
});

describe('a refused passport save of a desk', () => {
  it('says which field, and nothing of the row the draft holds', async () => {
    await asOwner(db, async () => {
      await editedDraft('fix', [SMALL_HOTEL, VISA_ITEM]);
      // Sales gives passenger 2 a marriage date and an e-mail address in the draft; the desk then corrects the date of birth.
      await one(OWNER, VSQL.identity, [DEAL, 2, 2, JSON.stringify({ dateOfBirth: '1990-05-17', nationality: 'Indian', passportNumber: DRAFT_NUMBER,
        passportExpiry: '2030-01-31', dateOfMarriage: '2015-02-14', email: 'draft@example.test' })]);
      const rows = () => sql<{ j: string }>(`select to_jsonb(x)::text as j from public.traveller_identities x where x.deal_id = $1
        union all select to_jsonb(m)::text from ${TABLE} m where m.deal_id = $1 order by 1`, [DEAL]);
      const before = await rows();
      await db.exec('savepoint refused_save');
      let refused: { code?: string; message?: string; hint?: string; detail?: string; where?: string } | null = null;
      try {
        await one(VISA_DESK, VSQL.identity, [DEAL, 2, 2, JSON.stringify({ dateOfBirth: '2016-03-01', nationality: 'Indian',
          passportNumber: DESK_NUMBER, passportExpiry: '2030-01-31' })]);
      } catch (e) {
        refused = e as NonNullable<typeof refused>;
      }
      await db.exec('rollback to savepoint refused_save');
      expect(refused).toMatchObject({ code: '22023', message: 'invalid_input', hint: 'dateOfMarriage' });
      expect(refused!.detail ?? '').toBe('');
      const said = [refused!.message, refused!.hint, refused!.detail].join(' ');
      for (const needle of [DRAFT_NUMBER, 'draft@example.test', '2015-02-14', '1990-05-17', '2030-01-31']) expect(said.includes(needle), needle).toBe(false);
      expect(await rows()).toEqual(before);
    });
  }, TIMEOUT);
});

describe('the history rows of this release', () => {
  /** The keys each history row may hold: ids, numbers, counts, field names and outcomes. */
  const ALLOWED: Record<string, string[]> = {
    'booking.passenger_image_taken': ['dealId', 'versionNo', 'seq', 'hasPassport'],
    'booking.travellers_saved': ['dealId', 'versionNo', 'travellerCount', 'removedCount', 'rowVersion', 'imagesTaken', 'added'],
    'booking.traveller_identity_saved': ['seq', 'changedFields', 'rowVersion', 'ageDerived', 'route', 'target'],
    'booking.id_proof_detached': ['dealId', 'fileId', 'reason'],
    'booking.passenger_images_settled': ['dealId', 'versionNo', 'outcome', 'touched', 'added', 'nameChanged', 'acceptedFilesRemoved', 'draftFilesKept'],
    'booking.passengers_restored': ['dealId', 'versionNo', 'outcome', 'restored', 'addedRemoved', 'draftFilesRemoved'],
    'booking.passenger_images_old': ['dealId', 'versionNo', 'images', 'oldestDays'],
  };
  async function checkRows(expected: string[]): Promise<void> {
    const rows = await sql<{ action: string; details: Record<string, unknown>; whole: string }>(
      `select action, details, to_jsonb(a)::text as whole from public.audit_events a where action = any($1::text[]) order by id`, [Object.keys(ALLOWED)]);
    for (const action of expected) expect(rows.some((r) => r.action === action), action).toBe(true);
    for (const r of rows) {
      expect(Object.keys(r.details).filter((k) => !ALLOWED[r.action]!.includes(k)), r.action).toEqual([]);
      for (const needle of [RENAMED, ADDED, ...TRAVELLERS.map((t) => t.fullName), DRAFT_NUMBER, DESK_NUMBER, 'Z100000', '1990-05-17']) {
        expect(r.whole.includes(needle), `${r.action}: ${needle}`).toBe(false);
      }
      h.expectNoAmountIn(r.details, [SELLING, NEW_SELLING], r.action);
    }
  }
  const EDITS = ['booking.passenger_image_taken', 'booking.travellers_saved', 'booking.traveller_identity_saved'];

  it.each(KINDS)('hold ids, numbers and field names only, in a %s that is given up', async (kind) => {
    await asOwner(db, async () => {
      await giveUp(await editedDraft(kind, [SMALL_HOTEL, VISA_ITEM]));
      await checkRows([...EDITS, 'booking.id_proof_detached', 'booking.passengers_restored']);
    });
  }, TIMEOUT);

  it.each(KINDS)('hold ids, numbers and field names only, in a %s that goes through', async (kind) => {
    await asOwner(db, async () => {
      await submit(await editedDraft(kind, [SMALL_HOTEL, VISA_ITEM]));
      await checkRows([...EDITS, 'booking.id_proof_detached', 'booking.passenger_images_settled']);
    });
  }, TIMEOUT);

  it('hold ids, numbers and field names only, for a draft that stays open long on a removed Deal', async () => {
    await asOwner(db, async () => {
      const d = await editedDraft('fix', [SMALL_HOTEL, VISA_ITEM]);
      // SYNTHETIC FIXTURE STEP: images of 31 days ago.
      await db.exec('set local session_replication_role = replica');
      await sql(`update ${TABLE} set created_at = now() - interval '31 days' where booking_version_id = $1`, [d.versionId]);
      await db.exec('set local session_replication_role = origin');
      await h.liveDeal(DEAL);
      await sql(`select authz.remove_bitrix_deals(array[$1]::uuid[], 'pipeline_not_eligible')`, [DEAL]);
      await sql('select authz.draft_passenger_images_sweep()');
      await checkRows(['booking.passenger_images_old']);
    });
  }, TIMEOUT);
});
