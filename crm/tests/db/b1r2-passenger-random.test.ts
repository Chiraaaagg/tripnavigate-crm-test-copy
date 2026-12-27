import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SQL, VISA_DESK } from './acc-support';
import { ACC, DEAL, HOTEL, HOTEL_ITEM, type Item, OWNER, PURCHASE, REASON, SQLB, VISA_ITEM, rid, sha } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { VISA_CLAIM_SQL } from './b11-support';
import { screenshotFlight } from './flight-support';
import { SQL as VSQL } from './visa-e-support';

/**
 * Batch 1 release 2: long mixed sequences of passenger, passport and ID file
 * commands in a draft that follows a confirmed version, against a plain model
 * of the rules.
 *
 * After every step the Visa desk reads the accepted booking, an ID file of the
 * draft belongs to a passenger under the name it was attached for, and the
 * draft's content hash has moved exactly when something it covers has. At the
 * end the draft is given up (every row is back) or goes through (its list is
 * the accepted one).
 *
 * The sequences come from fixed seeds. A failure names the seed and the steps
 * taken, so it can be repeated by running the case with that seed. Every
 * sequence runs in its own rolled-back transaction; synthetic data only.
 */

const SEEDS = [11, 23, 37, 58];
/** Every kind of step is drawn once, in a drawn order; then this many more. */
const MORE_STEPS = 5;
const TIMEOUT = 240_000;

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one } = h;

const BEGIN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r';
const FINISH = 'select public.traveller_id_proof_finish($1, $2) as r';
const REMOVE = 'select public.traveller_id_proof_remove($1, $2) as r';
const FILL = 'select public.deal_traveller_name_fill($1, $2, $3, $4, $5, $6) as r';
const SAVE = 'select public.deal_travellers_save($1, $2, $3::jsonb) as r';

/** Two people are enough for the hotel and the flight, so two of the four may leave the booking. */
const SMALL_STAY = { adults: 2, children: 0 };
const ITEMS: Item[] = [
  { ...HOTEL_ITEM, facts: { ...HOTEL, ...SMALL_STAY } },
  VISA_ITEM,
  { type: 'flight', facts: screenshotFlight(2), participants: [1, 2, 3, 4], budget: '2800000' },
];
/** A party of five with four names: Sales may fill the fifth on the confirmed booking. */
const PARTY = { paxTotal: 5, children: 1, infants: 0 };
/** Nine years old at the start of the trip, as booked. */
const CHILD_BORN = '2017-03-01';

type Kind = 'fix' | 'change';
type End = 'given up' | 'accepted';
type Row = Record<string, unknown>;
type Draft = { kind: Kind; versionId: string; baseId: string; changeId: string; hotelItem: string; visaTask: string };
type Live = { id: string; seq: number; full_name: string; traveller_type: string; age_years: number | null; special_needs: string | null };

// ---------------------------------------------------------------------------
// The generator (mulberry32): the same seed gives the same sequence
// ---------------------------------------------------------------------------
function generator(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  function shuffled<T>(list: readonly T[]): T[] {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(next() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }
  return { pick, shuffled };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------
async function sql<T = Row>(text: string, params: unknown[] = []): Promise<T[]> {
  await resetActor(db);
  return h.owner<T>(text, params);
}
const nameKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
const live = () => sql<Live>(`select id, seq, full_name, traveller_type, age_years, special_needs from public.deal_travellers
  where deal_id = $1 order by seq`, [DEAL]);
const wholeRows = async (table: string) => (await sql<{ j: Row }>(`select to_jsonb(t) as j from public.${table} t where t.deal_id = $1`, [DEAL])).map((r) => r.j);
const everything = async () => (await sql<{ j: string }>(`
  select to_jsonb(t)::text as j from public.deal_travellers t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.traveller_identities t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.traveller_id_proofs t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.visa_applications t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.booking_versions t where t.deal_id = $1
  union all select to_jsonb(t)::text from authz.booking_draft_passenger_images t where t.deal_id = $1
  order by 1`, [DEAL])).map((r) => r.j);
const rv = async (d: Draft) => {
  await resetActor(db);
  return h.versionRv(d.versionId);
};
/** What the Visa desk reads about the Deal's passengers, passports and ID files. */
async function deskReads(d: Draft): Promise<Row> {
  const documents = await one<{ files: Row[] }>(VISA_DESK, 'select public.deal_documents_list($1) as r', [DEAL]);
  return {
    workspace: await one<Row>(VISA_DESK, VSQL.workspace, [d.visaTask]),
    forTask: await one<Row>(VISA_DESK, 'select public.traveller_id_proofs_for_task($1) as r', [d.visaTask]),
    forDeal: await one<Row>(VISA_DESK, 'select public.traveller_id_proofs_for_deal($1) as r', [DEAL]),
    documents,
  };
}
/** Paths at which two answers differ; list entries with a passenger number are matched by it. */
function differences(a: unknown, b: unknown, path = ''): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isObject = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (Array.isArray(a) && Array.isArray(b)) {
    const numbered = [...a, ...b].every((e) => isObject(e) && typeof e.seq === 'number');
    const keyed = (list: unknown[]) => new Map(list.map((e, i) => [numbered ? `seq=${String((e as Row).seq)}` : String(i), e]));
    const [left, right] = [keyed(a), keyed(b)];
    return [...new Set([...left.keys(), ...right.keys()])].flatMap((k) => differences(left.get(k), right.get(k), `${path}[${k}]`));
  }
  if (isObject(a) && isObject(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => differences(a[k], b[k], path ? `${path}.${k}` : k));
  }
  return [path];
}
/** The draft's content hash, and the values it covers that these steps can move, read from the tables. */
async function hashed(d: Draft) {
  const [r] = await sql<{ hash: string; covers: string }>(`
    select authz.booking_content_hash(v.id) as hash,
      jsonb_build_array(
        (select jsonb_agg(jsonb_build_array(t.seq, t.full_name, t.traveller_type, t.age_years, t.special_needs, to_jsonb(t.special_requests)) order by t.seq)
         from public.deal_travellers t where t.deal_id = v.deal_id),
        (select jsonb_agg(jsonb_build_array(t.seq, x.date_of_birth, x.nationality, x.passport_number, x.passport_expiry) order by t.seq)
         from public.deal_travellers t join public.traveller_identities x on x.traveller_id = t.id
         where t.deal_id = v.deal_id and exists (
           select 1 from public.service_item_travellers p join public.service_items i on i.id = p.service_item_id
           where p.booking_version_id = v.id and p.traveller_seq = t.seq and i.service_type = 'visa')),
        (select jsonb_agg(jsonb_build_array(p.service_item_id, p.traveller_seq) order by p.service_item_id, p.traveller_seq)
         from public.service_item_travellers p where p.booking_version_id = v.id),
        (select jsonb_agg(jsonb_build_array(f.service_item_id, f.facts, f.purchase_budget_paise) order by f.service_item_id)
         from public.service_item_facts f where f.booking_version_id = v.id))::text as covers
    from public.booking_versions v where v.id = $1`, [d.versionId]);
  return r!;
}

// ---------------------------------------------------------------------------
// The booking and its draft
// ---------------------------------------------------------------------------
async function openDraft(kind: Kind): Promise<Draft> {
  const b = await h.approvedDeal(ITEMS, { trip: PARTY });
  await h.addRole(VISA_DESK.userId!, 'visa');
  const visaTask = h.taskOf(b, 'visa');
  await one(VISA_DESK, VISA_CLAIM_SQL, [visaTask]);
  // The accepted child has a date of birth that agrees with the age as booked.
  await one(VISA_DESK, VSQL.identity, [DEAL, 4, 1, JSON.stringify({ dateOfBirth: CHILD_BORN, nationality: 'Indian', passportNumber: `Z${1_000_000 + 4}`,
    passportExpiry: '2030-01-31' })]);
  const hotelTask = h.taskOf(b, 'hotel');
  const d = { kind, baseId: b.versionId, hotelItem: b.itemIds[0]!, visaTask };
  if (kind === 'fix') {
    await one(PURCHASE, SQL.purchaseClaim, [hotelTask]);
    await one(ACC, SQL.reviewReturn, [b.versionId, REASON, rid()]);
    return { ...d, changeId: '', versionId: (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId])).versionId };
  }
  await h.supplierBooked(hotelTask);
  const { changeRequestId } = await h.requestChange({ itemIds: b.itemIds });
  return { ...d, changeId: changeRequestId, versionId: (await h.openChange(changeRequestId)).versionId };
}
async function giveUp(d: Draft): Promise<void> {
  if (d.kind === 'fix') await one(OWNER, 'select public.booking_discard_draft($1, $2) as r', [d.versionId, await rv(d)]);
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
  } else {
    await h.newTotal(d.versionId, await h.editHotel(d.hotelItem, d.versionId, await rv(d), { ...SMALL_STAY, roomType: 'Synthetic Suite' }));
    const [changed] = await sql<{ ids: string[] }>('select authz.cr_changed_item_ids($1) as ids', [d.versionId]);
    await h.submitChange(d.changeId, changed!.ids);
    await h.decideChange(d.changeId, 'approve');
    await resetActor(db);
    for (const r of await h.reconfirmations(d.changeId)) await h.recordReconfirm(r.id, r.task_id, { newRatePaise: '12000000' });
  }
  const [v] = await sql<{ status: string }>('select status from public.booking_versions where id = $1', [d.versionId]);
  expect(v!.status, 'the draft is the accepted version').toBe('confirmed');
}

// ---------------------------------------------------------------------------
// One sequence
// ---------------------------------------------------------------------------
const STEPS = ['rename', 'rename again', 'spelling', 'remove', 'add', 'post a removed number', 'type the name back', 'type, age or needs',
  'passport by Sales', 'passport by Sales on a renamed passenger', 'passport by the desk', 'passport by the desk on a renamed or removed passenger',
  'attach an ID', 'attach an ID to a renamed passenger', 'attach an ID, then remove the passenger', 'remove an ID', 'fill a name'] as const;
type Step = (typeof STEPS)[number];
/** The steps that found something to act on, by kind of draft, and the sequences that ended. */
const performed: Record<Kind, Set<Step>> = { fix: new Set(), change: new Set() };
let ended = 0;

async function sequence(seed: number, kind: Kind, end: End): Promise<void> {
  const { pick, shuffled } = generator(seed);
  const taken: string[] = [];
  try {
    const d = await openDraft(kind);
    // The state before the draft is read once the draft is open and before its first edit.
    /** The accepted passenger and passport of each number, moved only by desk entries and by the filled name. */
    const accepted = new Map<number, { passenger: Row; passport: Row | null }>();
    const passports = await wholeRows('traveller_identities');
    for (const p of await wholeRows('deal_travellers')) {
      accepted.set(p.seq as number, { passenger: p, passport: passports.find((x) => x.traveller_id === p.id) ?? null });
    }
    expect([...accepted.keys()].sort()).toEqual([1, 2, 3, 4]);
    const filesBefore = await wholeRows('traveller_id_proofs');
    /** The name each file was attached for. */
    const attachedFor = new Map<string, string>();
    for (const f of filesBefore) attachedFor.set(f.id as string, nameKey(accepted.get(f.traveller_seq as number)!.passenger.full_name as string));
    /** The passport number each live passenger is expected to hold. */
    const numbers = new Map<number, string | null>([...accepted].map(([seq, a]) => [seq, (a.passport?.passport_number as string | undefined) ?? null]));
    const goneSeqs = new Map<number, string>();
    let baseline = await deskReads(d);
    let serial = 0;
    let filled = false;

    const acceptedName = (seq: number) => {
      const a = accepted.get(seq);
      return a ? nameKey(a.passenger.full_name as string) : null;
    };
    const renamedNow = (rows: Live[]) => rows.filter((t) => accepted.has(t.seq) && nameKey(t.full_name) !== acceptedName(t.seq));
    const sameNow = (rows: Live[]) => rows.filter((t) => accepted.has(t.seq) && nameKey(t.full_name) === acceptedName(t.seq));
    const newName = () => `Synthetic Draft Person ${seed} ${(serial += 1)}`;
    const newNumber = (who: string) => `SYN${who}${String(seed).padStart(3, '0')}${String((serial += 1)).padStart(3, '0')}`;
    const posted = (rows: Live[]) => rows.map((t) => ({ seq: t.seq, fullName: t.full_name, type: t.traveller_type, ageYears: t.age_years,
      specialNeeds: t.special_needs }));
    const save = async (rows: Live[]) => one(OWNER, SAVE, [DEAL, await rv(d), JSON.stringify(posted(rows))]);
    const edited = async (rows: Live[], seq: number, over: Partial<Live>) => save(rows.map((t) => (t.seq === seq ? { ...t, ...over } : t)));
    /** Runs a command that must be refused and leave every row as it is. */
    async function waits(actor: Actor, text: string, params: unknown[], refusal: Row): Promise<void> {
      const before = await everything();
      expect(await h.attempt(actor, text, params)).toMatchObject({ ok: false, ...refusal });
      expect(await everything()).toEqual(before);
    }
    /** Two of the accepted four stay, so each service keeps somebody. */
    const removable = (rows: Live[]) => rows.filter((t) => t.seq > 4 || rows.filter((o) => o.seq <= 4).length > 2);
    async function takeOff(rows: Live[], t: Live): Promise<void> {
      await save(rows.filter((o) => o.seq !== t.seq));
      goneSeqs.set(t.seq, t.full_name);
      numbers.delete(t.seq);
    }
    async function attach(t: Live): Promise<string> {
      const begun = await h.attempt<{ fileId: string; objectPath: string }>(OWNER, BEGIN, [DEAL, t.seq, rid(), 'id-file.jpg', 'image/jpeg', 2048, sha()]);
      if (!begun.ok) {
        expect(begun).toMatchObject({ error: 'id_proof_limit', code: '55000' });
        return 'full';
      }
      await sql(`insert into storage.objects (bucket_id, name, metadata) values ('traveller-id-proofs', $1, jsonb_build_object('size', 2048::bigint))`,
        [begun.value.objectPath]);
      expect(await one(OWNER, FINISH, [begun.value.fileId, true])).toMatchObject({ status: 'stored' });
      attachedFor.set(begun.value.fileId, nameKey(t.full_name));
      return 'stored';
    }
    async function salesPassport(t: Live): Promise<string> {
      const row = (await wholeRows('traveller_identities')).find((x) => x.traveller_id === t.id);
      const number = newNumber('S');
      await one(OWNER, VSQL.identity, [DEAL, t.seq, row?.row_version ?? 0, JSON.stringify({ dateOfBirth: row?.date_of_birth ?? '1988-01-02',
        nationality: row?.nationality ?? 'Indian', passportNumber: number, passportExpiry: row?.passport_expiry ?? '2031-01-31' })]);
      numbers.set(t.seq, number);
      return number;
    }
    /** The passport the desk sees, saved with another number. */
    function deskParams(seq: number, number: string): unknown[] {
      const x = accepted.get(seq)!.passport!;
      return [DEAL, seq, x.row_version, JSON.stringify({ dateOfBirth: x.date_of_birth, nationality: x.nationality, passportNumber: number,
        passportExpiry: x.passport_expiry })];
    }

    /** Runs one step; returns what it did, and which paths of the desk's reads it may move. Null: nothing to do it on. */
    async function run(step: Step): Promise<{ did: string; moves?: RegExp } | null> {
      const rows = await live();
      const renamed = renamedNow(rows);
      switch (step) {
        case 'rename':
        case 'rename again': {
          const from = step === 'rename' ? rows : renamed;
          if (from.length === 0) return null;
          const t = pick(from);
          const name = newName();
          await edited(rows, t.seq, { full_name: name });
          return { did: `${t.seq} becomes ${name}` };
        }
        case 'spelling': {
          const t = pick(rows);
          await edited(rows, t.seq, { full_name: t.full_name === t.full_name.toUpperCase() ? t.full_name.toLowerCase() : t.full_name.toUpperCase() });
          return { did: `${t.seq} in other letters` };
        }
        case 'remove': {
          const from = removable(rows);
          if (from.length === 0) return null;
          const t = pick(from);
          await takeOff(rows, t);
          return { did: `${t.seq} off` };
        }
        case 'add': {
          const [high] = await sql<{ n: number }>('select authz.deal_traveller_seq_high($1) as n', [DEAL]);
          const seq = high!.n + 1;
          const child = pick([true, false]);
          await save([...rows, { id: '', seq, full_name: newName(), traveller_type: child ? 'child' : 'adult', age_years: child ? 7 : null, special_needs: null }]);
          numbers.set(seq, null);
          return { did: `${seq} on` };
        }
        case 'post a removed number': {
          if (goneSeqs.size === 0) return null;
          const seq = pick([...goneSeqs.keys()]);
          const name = pick([goneSeqs.get(seq)!, 'Synthetic Other Person']);
          await waits(OWNER, SAVE, [DEAL, await rv(d), JSON.stringify([...posted(rows), { seq, fullName: name, type: 'adult' }])],
            { error: 'traveller_seq_reused', code: '22023' });
          return { did: `${seq} posted again as ${name}` };
        }
        case 'type the name back': {
          if (renamed.length === 0) return null;
          const t = pick(renamed);
          const before = accepted.get(t.seq)!;
          await edited(rows, t.seq, { full_name: before.passenger.full_name as string });
          numbers.set(t.seq, (before.passport?.passport_number as string | undefined) ?? null);
          return { did: `${t.seq} has the accepted name again` };
        }
        case 'type, age or needs': {
          const t = pick(rows);
          const over: Partial<Live> = t.traveller_type === 'child'
            ? pick<Partial<Live>>([{ age_years: 8 }, { special_needs: `Synthetic need ${(serial += 1)}` }])
            : pick<Partial<Live>>([{ traveller_type: 'child', age_years: 7 }, { special_needs: `Synthetic need ${(serial += 1)}` }]);
          await edited(rows, t.seq, over);
          return { did: `${t.seq} ${JSON.stringify(over)}` };
        }
        case 'passport by Sales':
        case 'passport by Sales on a renamed passenger': {
          const from = step === 'passport by Sales' ? rows : renamed;
          if (from.length === 0) return null;
          const t = pick(from);
          return { did: `${t.seq} gets ${await salesPassport(t)}` };
        }
        case 'passport by the desk': {
          const from = sameNow(rows).filter((t) => t.seq <= 4);
          if (from.length === 0) return null;
          const t = pick(from);
          const number = newNumber('D');
          await one(VISA_DESK, VSQL.identity, deskParams(t.seq, number));
          const a = accepted.get(t.seq)!;
          a.passport = { ...a.passport!, passport_number: number, row_version: (a.passport!.row_version as number) + 1, updated_by: VISA_DESK.userId! };
          numbers.set(t.seq, number);
          return { did: `${t.seq} gets ${number}`, moves: new RegExp(`^workspace\\.applicants\\[seq=${t.seq}\\]\\.passport\\.(number|identityRowVersion)$`) };
        }
        case 'passport by the desk on a renamed or removed passenger': {
          const from = [1, 2, 3, 4].filter((seq) => !sameNow(rows).some((t) => t.seq === seq));
          if (from.length === 0) return null;
          const seq = pick(from);
          await waits(VISA_DESK, VSQL.identity, deskParams(seq, newNumber('D')), { error: 'wrong_state', code: '55000', hint: 'passenger_name_change' });
          return { did: `${seq} waits` };
        }
        case 'attach an ID':
        case 'attach an ID to a renamed passenger': {
          const from = step === 'attach an ID' ? rows : renamed;
          if (from.length === 0) return null;
          const t = pick(from);
          return { did: `${t.seq} ${await attach(t)}` };
        }
        case 'attach an ID, then remove the passenger': {
          const from = removable(rows);
          if (from.length === 0) return null;
          const t = pick(from);
          const what = await attach(t);
          await takeOff(rows, t);
          return { did: `${t.seq} ${what}, then off` };
        }
        case 'remove an ID': {
          const files = await sql<{ id: string; row_version: number; draft: boolean; seq: number }>(
            `select id, row_version, draft_version_id is not null as draft, traveller_seq as seq from public.traveller_id_proofs
             where deal_id = $1 and status = 'stored' order by traveller_seq, stored_at, id`, [DEAL]);
          const kindOfFile = pick([true, false]);
          const from = files.some((f) => f.draft === kindOfFile) ? files.filter((f) => f.draft === kindOfFile) : files;
          if (from.length === 0) return null;
          const f = from[0]!;
          if (f.draft) expect(await one(OWNER, REMOVE, [f.id, f.row_version])).toMatchObject({ status: 'removed' });
          else await waits(OWNER, REMOVE, [f.id, f.row_version], { error: 'traveller_identity_locked', code: '55000', hint: 'accepted_file' });
          return { did: `${f.draft ? 'draft' : 'accepted'} file of ${f.seq}` };
        }
        case 'fill a name': {
          if (filled) return null;
          const [slots] = await sql<{ s: Array<{ seq: number }> }>('select authz.flight_name_slots($1) as s', [DEAL]);
          const seq = slots!.s[0]!.seq;
          const before = await rv(d);
          await one(OWNER, FILL, [DEAL, d.baseId, seq, newName(), 'adult', rid()]);
          filled = true;
          expect(await rv(d), 'an open draft is told of the new name').toBeGreaterThan(before);
          accepted.set(seq, { passenger: (await wholeRows('deal_travellers')).find((t) => t.seq === seq)!, passport: null });
          numbers.set(seq, null);
          return { did: `${seq} named`, moves: new RegExp(`^forDeal\\.travellers\\[seq=${seq}\\]$`) };
        }
      }
    }

    const plan: Step[] = [...shuffled(STEPS), ...Array.from({ length: MORE_STEPS }, () => pick(STEPS))];
    for (const step of plan) {
      taken.push(`${step}: (running)`);
      const before = await hashed(d);
      const r = await run(step);
      taken[taken.length - 1] = `${step}: ${r?.did ?? 'nothing to do it on'}`;
      if (!r) continue;
      performed[kind].add(step);

      const reads = await deskReads(d);
      expect(differences(baseline, reads).filter((p) => !r.moves?.test(p)), 'the desk reads the accepted booking').toEqual([]);
      baseline = reads;
      const after = await hashed(d);
      expect(after.hash !== before.hash, 'the content hash moves exactly when a value it covers moves').toBe(after.covers !== before.covers);
      const rows = await live();
      const held = await wholeRows('traveller_identities');
      expect(rows.map((t) => [t.seq, held.find((x) => x.traveller_id === t.id)?.passport_number ?? null]), 'passport numbers of the draft')
        .toEqual([...numbers].sort(([a], [b]) => a - b));
      const open = await sql<{ id: string; name: string | null }>(`select f.id, t.full_name as name from public.traveller_id_proofs f
        left join public.deal_travellers t on t.id = f.traveller_id
        where f.deal_id = $1 and f.draft_version_id is not null and f.status <> 'removed'`, [DEAL]);
      for (const f of open) expect(f.name === null ? null : nameKey(f.name), `draft file ${f.id}`).toBe(attachedFor.get(f.id));
      const now = new Map((await wholeRows('traveller_id_proofs')).map((f) => [f.id, f]));
      for (const f of filesBefore) expect(now.get(f.id), 'an accepted file').toEqual(f);
    }

    if (end === 'given up') {
      const images = (await sql<{ seq: number }>('select seq from authz.booking_draft_passenger_images where deal_id = $1', [DEAL])).map((i) => i.seq);
      taken.push('given up');
      await giveUp(d);
      // Named exception: the age and the time of the last change of a child or infant the draft never touched.
      const compared = (p: Row) => {
        if (p.traveller_type === 'adult' || images.includes(p.seq as number)) return p;
        const rest = { ...p };
        delete rest.age_years;
        delete rest.updated_at;
        return rest;
      };
      const bySeq = (a: Row, b: Row) => (a.seq as number) - (b.seq as number);
      const byPerson = (a: Row, b: Row) => String(a.traveller_id).localeCompare(String(b.traveller_id));
      expect((await wholeRows('deal_travellers')).sort(bySeq).map(compared)).toEqual([...accepted.values()].map((a) => a.passenger).sort(bySeq).map(compared));
      expect((await wholeRows('traveller_identities')).sort(byPerson))
        .toEqual([...accepted.values()].flatMap((a) => (a.passport ? [a.passport] : [])).sort(byPerson));
      const files = await wholeRows('traveller_id_proofs');
      expect(filesBefore.map((f) => files.find((x) => x.id === f.id))).toEqual(filesBefore);
      expect(files.filter((f) => !filesBefore.some((b) => b.id === f.id) && f.status !== 'removed')).toEqual([]);
      expect(differences(baseline, await deskReads(d)), 'the desk reads the accepted booking').toEqual([]);
    } else {
      // What a complete draft still needs: an ID for each adult the draft names, and at least one change.
      let rows = await live();
      await edited(rows, rows[0]!.seq, { special_needs: 'Synthetic: final note' });
      rows = await live();
      const own = await sql<{ traveller_id: string }>(`select traveller_id from public.traveller_id_proofs
        where deal_id = $1 and status = 'stored' and draft_version_id is not null`, [DEAL]);
      for (const t of rows) {
        const keepsAccepted = t.seq <= 4 && nameKey(t.full_name) === acceptedName(t.seq);
        if (t.traveller_type === 'adult' && !keepsAccepted && !own.some((f) => f.traveller_id === t.id)) expect(await attach(t)).toBe('stored');
      }
      taken.push('completed and submitted');
      const list = await live();
      await submit(d);
      expect(await live()).toEqual(list);
      expect(await sql(`select seq, full_name, traveller_type, age_years, special_needs from public.booking_version_travellers
        where booking_version_id = $1 order by seq`, [d.versionId])).toEqual(list.map((t) => ({ seq: t.seq, full_name: t.full_name,
        traveller_type: t.traveller_type, age_years: t.age_years, special_needs: t.special_needs })));
      expect(await sql('select seq from authz.booking_draft_passenger_images where deal_id = $1', [DEAL])).toEqual([]);
      const files = (await wholeRows('traveller_id_proofs')).filter((f) => f.status !== 'removed');
      expect(files.filter((f) => f.draft_version_id !== null)).toEqual([]);
      for (const f of files) {
        const t = list.find((x) => x.id === f.traveller_id);
        expect(t ? nameKey(t.full_name) : null, `file ${String(f.id)}`).toBe(attachedFor.get(f.id as string));
      }
    }
    ended += 1;
  } catch (error) {
    const e = error as Error;
    e.message = `seed ${seed}, ${kind}, ${end}\n${taken.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}\n${e.message}`;
    throw e;
  }
}

describe.each<Kind>(['fix', 'change'])('a drawn sequence of passenger steps in a %s', (kind) => {
  it.each(SEEDS)('seed %i: the desks keep the accepted booking, and a give-up brings every row back', async (seed) => {
    await asOwner(db, () => sequence(seed, kind, 'given up'));
  }, TIMEOUT);

  it.each(SEEDS)('seed %i: the desks keep the accepted booking until the draft goes through, and then its list is the accepted one', async (seed) => {
    await asOwner(db, () => sequence(seed, kind, 'accepted'));
  }, TIMEOUT);
});

describe('the generator', () => {
  it('performs every kind of step, in a fix and in a change', (ctx) => {
    // Only after a whole run: one seed on its own need not reach every step.
    if (ended < SEEDS.length * 4) ctx.skip();
    for (const kind of ['fix', 'change'] as const) expect(STEPS.filter((s) => !performed[kind].has(s)), kind).toEqual([]);
  });

  it('gives the same sequence for the same seed', () => {
    const drawn = (seed: number) => {
      const g = generator(seed);
      return [...g.shuffled(STEPS), g.pick(STEPS), g.pick(STEPS)];
    };
    for (const seed of SEEDS) expect(drawn(seed)).toEqual(drawn(seed));
    expect(new Set(SEEDS.map((s) => drawn(s).join('|'))).size).toBe(SEEDS.length);
  });
});
