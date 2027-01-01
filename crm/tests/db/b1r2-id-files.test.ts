import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, SYNTHETIC_INTAKE_CONFIG as CONFIG, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SQL, VISA_DESK } from './acc-support';
import { ACC, DEAL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SQLB, VISA_ITEM, rid, sha } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { CHECKLIST_SQL, SVC, TRAVELLERS } from './b1-support';
import { FORM_SQL, VISA_CLAIM_SQL } from './b11-support';

/**
 * Batch 1 release 2 (20261228000500): passenger ID files while a draft that
 * follows a confirmed booking version is open (a fix of a returned booking, or
 * a change after a supplier confirmed). A file attached then belongs to the
 * draft: the booking form's own readers see it, the desks and Accounts see the
 * accepted passengers and files, and it is not copied to Bitrix.
 *
 * Only the functions of that file are under test. What the passenger commands
 * leave behind (image rows, a renamed or deleted passenger row, a settled
 * draft) is set here as table owner. Every case runs in its own rolled-back
 * transaction; synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one, owner } = h;

const BEGIN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r';
/** The same command with the name the form showed. */
const BEGIN_SHOWN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7, $8) as r';
const REMOVE = 'select public.traveller_id_proof_remove($1, $2) as r';
const DOWNLOAD = 'select public.traveller_id_proof_authorize_download($1) as r';
const FOR_TASK = 'select public.traveller_id_proofs_for_task($1) as r';
const FOR_DEAL = 'select public.traveller_id_proofs_for_deal($1) as r';
const DOCUMENTS = 'select public.deal_documents_list($1) as r';
const CLAIM = 'select public.bitrix_id_proof_copy_claim($1, $2) as r';

const RENAMED = 'Synthetic Person Renamed';
const ADDED = 'Synthetic Person Added';

type Begun = { fileId: string; objectPath: string | null; outcome: string; status: string; rowVersion: number };
type Draft = { versionId: string; hotelTask: string; visaTask: string };
type Kind = 'fix' | 'change';
type Listed = { travellers: Array<{ seq: number; fullName: string; type: string; idProofs: Array<{ fileId: string }> }> };
type Documents = { files: Array<{ kind: string; id: string; context: { travellerSeq?: number } }> };
type Checklist = { items: Array<{ code: string; blocking: boolean; travellerSeqs?: number[] }> };

/** Hotel and visa for four people, approved; Purchase holds the hotel task, the Visa desk the visa task. */
async function accepted() {
  const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
  await h.addRole(VISA_DESK.userId!, 'visa');
  const visaTask = h.taskOf(b, 'visa');
  await one(VISA_DESK, VISA_CLAIM_SQL, [visaTask]);
  return { b, visaTask, hotelTask: h.taskOf(b, 'hotel') };
}
/** Accounts returns the accepted package and Sales opens the fix. */
async function openFix(versionId: string): Promise<string> {
  await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [versionId, REASON, rid()]);
  return (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [versionId])).versionId;
}
async function openDraftOf(kind: Kind): Promise<Draft> {
  const { b, visaTask, hotelTask } = await accepted();
  if (kind === 'fix') {
    await one(PURCHASE, SQL.purchaseClaim, [hotelTask]);
    return { versionId: await openFix(b.versionId), hotelTask, visaTask };
  }
  await h.supplierBooked(hotelTask);
  const cr = await h.requestChange({ itemIds: [b.itemIds[0]!] });
  return { versionId: (await h.openChange(cr.changeRequestId)).versionId, hotelTask, visaTask };
}

// ---------------------------------------------------------------------------
// SYNTHETIC FIXTURE STEPS: what the passenger commands leave behind, as table owner.
// ---------------------------------------------------------------------------
async function asPassengerCommand(run: () => Promise<unknown>): Promise<void> {
  await resetActor(db);
  await owner(`select set_config('authz.passenger_draft', 'on:' || txid_current()::text, true)`);
  await run();
  await owner(`select set_config('authz.passenger_draft', '', true)`);
}
const touchedImage = (versionId: string, seq: number, nameChanged: boolean) => owner(
  `insert into authz.booking_draft_passenger_images
     (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, name_changed, passenger, passport, created_by)
   select $1, t.deal_id, t.legal_entity_id, t.seq, 'touched', t.id, $3, to_jsonb(t),
          (select to_jsonb(x) from public.traveller_identities x where x.traveller_id = t.id), $4
   from public.deal_travellers t where t.deal_id = $5 and t.seq = $2`,
  [versionId, seq, nameChanged, OWNER.userId, DEAL]);
/** The passenger was edited in the draft and kept their name. */
const edited = (d: Draft, seq: number) => asPassengerCommand(async () => {
  await touchedImage(d.versionId, seq, false);
  await owner(`update public.deal_travellers set special_needs = 'Synthetic: aisle seat' where deal_id = $1 and seq = $2`, [DEAL, seq]);
});
const renamed = (d: Draft, seq: number, name = RENAMED) => asPassengerCommand(async () => {
  await touchedImage(d.versionId, seq, true);
  await owner('update public.deal_travellers set full_name = $3 where deal_id = $1 and seq = $2', [DEAL, seq, name]);
});
const removed = (d: Draft, seq: number) => asPassengerCommand(async () => {
  await touchedImage(d.versionId, seq, true);
  await owner('delete from public.deal_travellers where deal_id = $1 and seq = $2', [DEAL, seq]);
});
const added = (d: Draft, seq: number) => asPassengerCommand(async () => {
  await owner(`insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
    select id, legal_entity_id, $2, $3, 'adult' from public.deals where id = $1`, [DEAL, seq, ADDED]);
  await owner(`insert into authz.booking_draft_passenger_images
      (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, created_by)
    select $1, t.deal_id, t.legal_entity_id, t.seq, 'added', t.id, $3
    from public.deal_travellers t where t.deal_id = $4 and t.seq = $2`, [d.versionId, seq, OWNER.userId, DEAL]);
});

// ---------------------------------------------------------------------------
// Small reads
// ---------------------------------------------------------------------------
const beginParams = (seq: number, requestId = rid()) => [DEAL, seq, requestId, 'id-file.jpg', 'image/jpeg', 2048, sha()];
const begin = (seq: number) => one<Begun>(OWNER, BEGIN, beginParams(seq));
const attach = (seq: number) => h.storeIdProof(OWNER, DEAL, seq);
const fileRow = async (id: string) => {
  await resetActor(db);
  return (await owner<{ status: string; row_version: number; draft_version_id: string | null; removed_reason: string | null }>(
    'select status, row_version, draft_version_id, removed_reason from public.traveller_id_proofs where id = $1', [id]))[0]!;
};
/** The stored file of each accepted passenger, by number. */
async function acceptedFiles(): Promise<Record<number, string>> {
  await resetActor(db);
  const rows = await owner<{ seq: number; id: string }>(
    `select traveller_seq as seq, id from public.traveller_id_proofs
     where deal_id = $1 and status = 'stored' and draft_version_id is null order by traveller_seq`, [DEAL]);
  expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  return Object.fromEntries(rows.map((r) => [r.seq, r.id]));
}
const idIssue = async (versionId: string) => {
  await resetActor(db);
  return (await owner<{ r: string[] }>('select authz.booking_issues($1) as r', [versionId]))[0]!.r.includes('id_proof_missing');
};
/** Numbers the checklist names as waiting for an ID file: adults, then children. */
const waiting = async () => {
  const { items } = await one<Checklist>(OWNER, CHECKLIST_SQL, [DEAL]);
  const seqs = (code: string) => items.find((i) => i.code === code)?.travellerSeqs ?? [];
  return { adults: seqs('id_proof_missing'), children: seqs('id_proof_missing_child') };
};
const formFiles = async (actor: Actor) => {
  const form = await one<{ travellers: Array<{ seq: number; idProofs: Array<{ fileId: string }> }> }>(actor, FORM_SQL, [DEAL]);
  return Object.fromEntries(form.travellers.map((t) => [t.seq, t.idProofs.map((p) => p.fileId).sort()]));
};
const listOf = (r: Listed) => r.travellers.map((t) => ({ seq: t.seq, name: t.fullName, files: t.idProofs.map((p) => p.fileId).sort() }));
const idDocuments = async (actor: Actor) =>
  (await one<Documents>(actor, DOCUMENTS, [DEAL])).files.filter((f) => f.kind === 'id_proof');
const sorted = (...ids: string[]) => [...ids].sort();

const KINDS: Kind[] = ['fix', 'change'];

describe('attaching a file', () => {
  it.each(KINDS)('in a %s the file belongs to the draft, for an edited, an untouched and an added passenger', async (kind) => {
    await asOwner(db, async () => {
      const d = await openDraftOf(kind);
      const before = await acceptedFiles();
      await edited(d, 1);
      await added(d, 5);
      for (const seq of [1, 2, 5]) {
        const b = await begin(seq);
        expect(b).toEqual({ fileId: b.fileId, outcome: 'created', status: 'pending_upload', rowVersion: 1, objectPath: expect.any(String) });
        expect((await fileRow(b.fileId)).draft_version_id).toBe(d.versionId);
        const stored = await attach(seq);
        expect(await fileRow(stored)).toMatchObject({ status: 'stored', draft_version_id: d.versionId });
      }
      for (const id of Object.values(before)) expect(await fileRow(id)).toMatchObject({ status: 'stored', draft_version_id: null });
    });
  });

  it('in a fix an exact repeat answers with the same file', async () => {
    await asOwner(db, async () => {
      await openDraftOf('fix');
      const params = beginParams(1);
      const first = await one<Begun>(OWNER, BEGIN, params);
      expect(await one<Begun>(OWNER, BEGIN, params)).toEqual({ ...first, outcome: 'existing' });
    });
  });

  it('in a first draft, and with no draft open, the file belongs to no draft', async () => {
    await asOwner(db, async () => {
      await h.draft([HOTEL_ITEM]);
      expect((await fileRow((await begin(1)).fileId)).draft_version_id).toBeNull();
    });
    await asOwner(db, async () => {
      await accepted();
      expect((await fileRow(await attach(1))).draft_version_id).toBeNull();
    });
  });

  it('a passenger under another name has four places of their own; every other passenger shares four with the accepted files', async () => {
    await asOwner(db, async () => {
      const d = await openDraftOf('fix');
      await renamed(d, 1);
      for (let i = 0; i < 4; i += 1) expect((await begin(1)).outcome).toBe('created');
      await h.refused(OWNER, BEGIN, beginParams(1), 'id_proof_limit', '55000');
      for (let i = 0; i < 3; i += 1) expect((await begin(2)).outcome).toBe('created');
      await h.refused(OWNER, BEGIN, beginParams(2), 'id_proof_limit', '55000');
    });
  });
});

describe('the name the form showed', () => {
  const files = async () => {
    await resetActor(db);
    return owner('select id, status, row_version from public.traveller_id_proofs where deal_id = $1 order by id', [DEAL]);
  };
  const tryBegin = (seq: number, name: string | null) => h.attempt<Begun>(OWNER, BEGIN_SHOWN, [...beginParams(seq), name]);
  const REFUSED = { ok: false, error: 'not_found', code: 'P0002' };

  it('the same name, with other capitals or spaces, begins the upload; another name is not_found and leaves no file row', async () => {
    await asOwner(db, async () => {
      await accepted();
      const name = TRAVELLERS[0]!.fullName;
      for (const shown of [name, `  ${name.toUpperCase().replace(/ /g, '  ')} `]) {
        expect(await tryBegin(1, shown)).toMatchObject({ ok: true, value: { outcome: 'created' } });
      }
      const before = await files();
      for (const shown of [RENAMED, TRAVELLERS[1]!.fullName, '']) expect(await tryBegin(1, shown)).toMatchObject(REFUSED);
      // A person without a right to the booking form learns nothing about the name.
      for (const shown of [name, RENAMED]) await h.refused(ACC, BEGIN_SHOWN, [...beginParams(1), shown], 'not_authorized', '42501');
      expect(await files()).toEqual(before);
      expect(await tryBegin(1, null)).toMatchObject({ ok: true, value: { outcome: 'created' } });
      expect(await begin(2)).toMatchObject({ outcome: 'created' });
    });
  });

  it.each(KINDS)('in a %s a renamed passenger takes files under the name of the draft only', async (kind) => {
    await asOwner(db, async () => {
      const d = await openDraftOf(kind);
      await renamed(d, 1);
      const before = await files();
      expect(await tryBegin(1, TRAVELLERS[0]!.fullName)).toMatchObject(REFUSED);
      expect(await files()).toEqual(before);
      const begun = await tryBegin(1, RENAMED);
      expect(begun).toMatchObject({ ok: true, value: { outcome: 'created' } });
      if (begun.ok) expect((await fileRow(begun.value.fileId)).draft_version_id).toBe(d.versionId);
    });
  });
});

describe('readiness and the list of the booking form', () => {
  it.each(KINDS)('in a %s a passenger under another name needs an ID file attached in this draft; the others keep theirs', async (kind) => {
    await asOwner(db, async () => {
      const d = await openDraftOf(kind);
      const before = await acceptedFiles();
      expect(await idIssue(d.versionId)).toBe(false);
      expect(await waiting()).toEqual({ adults: [], children: [] });
      await renamed(d, 1);
      await edited(d, 2);
      await renamed(d, 4, 'Synthetic Child Renamed');
      expect(await idIssue(d.versionId)).toBe(true);
      expect(await waiting()).toEqual({ adults: [1], children: [4] });
      for (const actor of [OWNER, MANAGER]) {
        expect(await formFiles(actor)).toEqual({ 1: [], 2: [before[2]], 3: [before[3]], 4: [] });
      }
      // An upload that has not finished does not count yet.
      const pending = await begin(1);
      expect(await idIssue(d.versionId)).toBe(true);
      const own = await attach(1);
      const better = await attach(2);
      expect(await idIssue(d.versionId)).toBe(false);
      expect(await waiting()).toEqual({ adults: [], children: [4] });
      for (const actor of [OWNER, MANAGER]) {
        expect(await formFiles(actor)).toEqual({ 1: sorted(pending.fileId, own), 2: sorted(before[2]!, better), 3: [before[3]], 4: [] });
      }
      await attach(4);
      expect(await waiting()).toEqual({ adults: [], children: [] });
    });
  });
});

describe('removing a file', () => {
  it.each(KINDS)('in a %s a stored file of the accepted booking stays; a file of the draft is removed', async (kind) => {
    await asOwner(db, async () => {
      const d = await openDraftOf(kind);
      const before = await acceptedFiles();
      await renamed(d, 1);
      const own = await attach(1);
      for (const seq of [1, 2]) {
        const row = await fileRow(before[seq]!);
        for (const actor of [OWNER, MANAGER]) {
          await h.refusedHint(actor, REMOVE, [before[seq], row.row_version], 'traveller_identity_locked', /^accepted_file$/, '55000');
        }
        expect(await fileRow(before[seq]!)).toEqual(row);
      }
      expect(await h.audits('booking.id_proof_removed')).toEqual([]);
      const { row_version } = await fileRow(own);
      expect(await one(OWNER, REMOVE, [own, row_version])).toEqual({ fileId: own, status: 'removed', rowVersion: row_version + 1 });
      expect(await fileRow(own)).toMatchObject({ status: 'removed', removed_reason: 'staff', draft_version_id: d.versionId });
      expect(await acceptedFiles()).toEqual(before);
    });
  });

  it('with no draft open an accepted file is removed; in the fix opened next a repeat gives the same answer and an unfinished upload can go', async () => {
    await asOwner(db, async () => {
      const { b } = await accepted();
      const extra = await attach(2);
      const { row_version } = await fileRow(extra);
      const answer = { fileId: extra, status: 'removed', rowVersion: row_version + 1 };
      expect(await one(OWNER, REMOVE, [extra, row_version])).toEqual(answer);
      const pending = await begin(3);
      await openFix(b.versionId);
      expect(await one(OWNER, REMOVE, [extra, row_version])).toEqual(answer);
      expect(await one(OWNER, REMOVE, [pending.fileId, pending.rowVersion])).toMatchObject({ status: 'removed' });
    });
  });
});

describe('who sees what while the draft is open', () => {
  it.each(KINDS)('in a %s the desks and Accounts keep the accepted passengers and files; the readers of the booking form see the draft', async (kind) => {
    await asOwner(db, async () => {
      const d = await openDraftOf(kind);
      const files = await acceptedFiles();
      const outside: Actor[] = [VISA_DESK, PURCHASE, ACC];
      const inside: Actor[] = [OWNER, MANAGER];
      const taskReads: Array<[Actor, string]> = [[VISA_DESK, d.visaTask], [PURCHASE, d.hotelTask], [MANAGER, d.visaTask], [MANAGER, d.hotelTask]];
      const readOutside = async () => {
        const tasks: Listed[] = [];
        for (const [actor, task] of taskReads) tasks.push(await one<Listed>(actor, FOR_TASK, [task]));
        const deal: Array<{ list: Listed; documents: Documents['files'] }> = [];
        for (const actor of outside) deal.push({ list: await one<Listed>(actor, FOR_DEAL, [DEAL]), documents: await idDocuments(actor) });
        return { tasks, deal };
      };
      const before = await readOutside();
      const acceptedList = TRAVELLERS.map((t) => ({ seq: t.seq, name: t.fullName, files: [files[t.seq]] }));
      for (const list of [...before.tasks, ...before.deal.map((x) => x.list)]) expect(listOf(list)).toEqual(acceptedList);
      for (const x of before.deal) expect(sorted(...x.documents.map((f) => f.id))).toEqual(sorted(...Object.values(files)));

      await renamed(d, 1);
      await edited(d, 2);
      await removed(d, 3);
      await added(d, 5);
      const own = { 1: await attach(1), 2: await attach(2), 5: await attach(5) };
      const draftFiles = Object.values(own);

      // Outside the draft: the same answers as before the edits, whole.
      const during = await readOutside();
      expect(during).toEqual(before);
      const text = JSON.stringify(during);
      for (const needle of [RENAMED, ADDED, ...draftFiles]) expect(text.includes(needle)).toBe(false);
      for (const actor of outside) {
        for (const id of draftFiles) await h.refused(actor, DOWNLOAD, [id], 'not_found', 'P0002');
        for (const id of Object.values(files)) expect(await one(actor, DOWNLOAD, [id])).toMatchObject({ mime: 'image/jpeg' });
      }
      expect((await h.audits('booking.id_proof_viewed')).filter((a) => draftFiles.includes(a.target_id))).toEqual([]);

      // Inside the draft: its passengers and its files; the accepted files stay in the documents list.
      for (const actor of inside) {
        expect(listOf(await one<Listed>(actor, FOR_DEAL, [DEAL]))).toEqual([
          { seq: 1, name: RENAMED, files: [own[1]] },
          { seq: 2, name: TRAVELLERS[1]!.fullName, files: sorted(files[2]!, own[2]) },
          { seq: 4, name: TRAVELLERS[3]!.fullName, files: [files[4]] },
          { seq: 5, name: ADDED, files: [own[5]] },
        ]);
        expect(sorted(...(await idDocuments(actor)).map((f) => f.id))).toEqual(sorted(...Object.values(files), ...draftFiles));
        for (const id of draftFiles) expect(await one(actor, DOWNLOAD, [id])).toMatchObject({ mime: 'image/jpeg' });
      }
      expect(await one(OWNER, FOR_TASK, [d.visaTask])).toBeNull();
    });
  });

  it('once the file no longer belongs to a draft the desks and Accounts see and open it', async () => {
    await asOwner(db, async () => {
      const d = await openDraftOf('fix');
      const files = await acceptedFiles();
      const own = await attach(2);
      for (const actor of [VISA_DESK, ACC]) await h.refused(actor, DOWNLOAD, [own], 'not_found', 'P0002');
      await resetActor(db);
      await owner('update public.traveller_id_proofs set draft_version_id = null where id = $1', [own]);
      for (const actor of [VISA_DESK, ACC]) {
        expect(listOf(await one<Listed>(actor, FOR_DEAL, [DEAL]))[1]!.files).toEqual(sorted(files[2]!, own));
        expect((await idDocuments(actor)).map((f) => f.id)).toContain(own);
        expect(await one(actor, DOWNLOAD, [own])).toMatchObject({ mime: 'image/jpeg' });
      }
      expect(listOf(await one<Listed>(VISA_DESK, FOR_TASK, [d.visaTask]))[1]!.files).toEqual(sorted(files[2]!, own));
    });
  });
});

describe('the copy to Bitrix', () => {
  type Job = { jobId: string; travellerSeq: number };
  const claim = () => one<Job[]>(SVC, CLAIM, [10, 60]);
  const jobs = async (deal: string) => {
    await resetActor(db);
    return owner<{ status: string; last_error_code: string | null; proof: string }>(
      `select status, last_error_code, id_proof_id as proof from public.bitrix_id_proof_copy_jobs where deal_id = $1 order by created_at, id`, [deal]);
  };
  /** An imported Deal with one stored file, which is then made a file of its open draft (SYNTHETIC FIXTURE STEP). */
  async function draftFile(): Promise<{ deal: string; file: string; versionId: string }> {
    await resetActor(db);
    await owner('update public.integration_intake_config set bitrix_id_proof_copy = true where id = $1', [CONFIG]);
    const deal = await h.insertRealDeal('C7:NEW', 7, 991501);
    const { versionId } = await h.draftWithTravellers(OWNER, deal);
    const file = await h.storeIdProof(OWNER, deal, 1);
    await owner('update public.traveller_id_proofs set draft_version_id = $2 where id = $1', [file, versionId]);
    return { deal, file, versionId };
  }

  it('the job of a stored draft file waits and holds up no other file of the Deal; it is handed out once the file is ordinary', async () => {
    await asOwner(db, async () => {
      const { deal, file } = await draftFile();
      expect(await claim()).toEqual([]);
      expect(await jobs(deal)).toEqual([{ status: 'pending', last_error_code: null, proof: file }]);
      await h.storeIdProof(OWNER, deal, 2);
      expect((await claim()).map((j) => j.travellerSeq)).toEqual([2]);
      await resetActor(db);
      await owner(`update public.bitrix_id_proof_copy_jobs set lease_token = null, locked_until = null, next_attempt_at = now() + interval '1 hour'
        where deal_id = $1 and id_proof_id <> $2`, [deal, file]);
      expect(await claim()).toEqual([]);
      await resetActor(db);
      await owner('update public.traveller_id_proofs set draft_version_id = null where id = $1', [file]);
      expect((await claim()).map((j) => j.travellerSeq)).toEqual([1]);
    });
  });

  /** SYNTHETIC FIXTURE STEPS: a file goes with a changed name; a file is one of the draft, or an ordinary one. */
  const takeOff = async (file: string) => {
    await resetActor(db);
    await owner(`update public.traveller_id_proofs set status = 'removed', removed_reason = 'traveller_changed', removed_at = now() where id = $1`, [file]);
  };
  const ofDraft = async (file: string, versionId: string | null) => {
    await resetActor(db);
    await owner('update public.traveller_id_proofs set draft_version_id = $2 where id = $1', [file, versionId]);
  };
  // h.storeIdProof stores the same content each time, so every file of passenger 1 below is the same scan.

  it('the job of a removed draft file is cancelled; the same scan stored later is copied after all', async () => {
    await asOwner(db, async () => {
      const { deal, file } = await draftFile();
      await takeOff(file);
      expect(await claim()).toEqual([]);
      expect(await jobs(deal)).toEqual([{ status: 'cancelled', last_error_code: 'proof_removed', proof: file }]);
      const again = await h.storeIdProof(OWNER, deal, 1);
      expect(await jobs(deal)).toEqual([{ status: 'pending', last_error_code: null, proof: again }]);
      expect((await claim()).map((j) => j.travellerSeq)).toEqual([1]);
    });
  });

  it('the same scan attached again in the draft takes the job over; it is handed out once the file is ordinary', async () => {
    await asOwner(db, async () => {
      const { deal, file, versionId } = await draftFile();
      await takeOff(file);
      const again = await h.storeIdProof(OWNER, deal, 1);
      await ofDraft(again, versionId);
      expect(await claim()).toEqual([]);
      expect(await jobs(deal)).toEqual([{ status: 'pending', last_error_code: null, proof: again }]);
      expect(await claim()).toEqual([]);
      await ofDraft(again, null);
      expect((await claim()).map((j) => j.travellerSeq)).toEqual([1]);
      expect(await jobs(deal)).toEqual([{ status: 'pending', last_error_code: null, proof: again }]);
    });
  });

  it('two files with the same scan have one job; when its file goes it follows the other one, an ordinary file first, and is handed out once', async () => {
    await asOwner(db, async () => {
      const { deal, file, versionId } = await draftFile();
      const inDraft = await h.storeIdProof(OWNER, deal, 1);
      await ofDraft(inDraft, versionId);
      const ordinary = await h.storeIdProof(OWNER, deal, 1);
      expect(await jobs(deal)).toEqual([{ status: 'pending', last_error_code: null, proof: file }]);
      await takeOff(file);
      expect(await claim()).toEqual([]);
      expect(await jobs(deal)).toEqual([{ status: 'pending', last_error_code: null, proof: ordinary }]);
      expect((await claim()).map((j) => j.travellerSeq)).toEqual([1]);
      expect(await claim()).toEqual([]);
    });
  });

  it('the same scan of another passenger is not taken over', async () => {
    await asOwner(db, async () => {
      const { deal, file } = await draftFile();
      const other = await h.storeIdProof(OWNER, deal, 2);
      await takeOff(file);
      // Both jobs are made in this one transaction, so they are due at the same instant and the claim
      // would take them in the order of their random ids. The older file is due first, as in real use.
      await owner(`update public.bitrix_id_proof_copy_jobs set next_attempt_at = next_attempt_at - interval '1 second' where id_proof_id = $1`, [file]);
      expect((await claim()).map((j) => j.travellerSeq)).toEqual([2]);
      expect((await jobs(deal)).map((j) => [j.proof, j.status]).sort()).toEqual([[file, 'cancelled'], [other, 'pending']].sort());
    });
  });
});

describe('access', () => {
  it('the new helpers are callable by no API role; the replaced commands and reads keep their callers', async () => {
    const rights = async (signature: string) => (await owner<{ anon: boolean; staff: boolean; service: boolean }>(
      `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as staff,
              has_function_privilege('service_role', $1, 'execute') as service`, [signature]))[0];
    await asOwner(db, async () => {
      for (const s of ['authz.draft_view_allowed(uuid)', 'authz.id_proof_counts_in_draft(public.traveller_id_proofs)', 'authz.accepted_passengers(uuid)']) {
        expect(await rights(s), s).toEqual({ anon: false, staff: false, service: false });
      }
      for (const s of ['traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text)',
        'traveller_id_proof_begin(uuid, integer, uuid, boolean, text, text, integer, text, text)', 'traveller_id_proof_remove(uuid, integer)',
        'intake_checklist(uuid)', 'traveller_id_proofs_for_task(uuid)', 'traveller_id_proofs_for_deal(uuid)', 'deal_documents_list(uuid)',
        'traveller_id_proof_authorize_download(uuid)']) {
        expect(await rights(`public.${s}`), s).toEqual({ anon: false, staff: true, service: false });
      }
      expect(await rights('public.bitrix_id_proof_copy_claim(integer, integer)')).toEqual({ anon: false, staff: false, service: true });
    });
  });
});
