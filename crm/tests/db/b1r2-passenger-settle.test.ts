import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, claimsFor, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { SQL, TRIP } from './acc-support';
import { ACC, DEAL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SQLB, VISA_ITEM, rid } from './acc3-relb-support';
import { SQL2 } from './acc2-support';
import { auditHelpers } from './audit-support';

/**
 * Batch 1 release 2 (20261228000300): the accepted passengers when a draft that
 * follows a confirmed version ends. Submitted or applied: the draft's list is
 * the accepted one. Discarded, withdrawn, not possible or the Deal removed:
 * every passenger, passport and ID file is as before. The draft an ID file was
 * attached in is set as table owner. Every case runs in its own rolled-back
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

describe('the first statement of 20261228000100', () => {
  const file = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261228000100_b1r2_passenger_images.sql'), 'utf8');
  const statement = /^do \$\$\n[\s\S]*?\n\$\$;$/m.exec(file)?.[0] ?? '';

  it('comes before every other change of the file', () => {
    expect(statement).toContain('revises_version_id is not null');
    expect(file.indexOf(statement)).toBeLessThan(file.search(/^(create|alter|revoke) /m));
  });

  it('passes without a draft that follows a confirmed version and stops while one is open', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
      await resetActor(db);
      await db.exec(statement);
      await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, REASON, rid()]);
      await one(OWNER, SQLB.openRevision, [b.versionId]);
      await resetActor(db);
      await expectDbError(db, () => db.exec(statement), { code: '55000', message: /settle it first/ });
    });
  });
});

type Kind = 'change' | 'fix';
type Draft = { kind: Kind; versionId: string; baseId: string; itemIds: string[]; hotelTask: string; changeId: string };
const RENAMED = 'Synthetic Traveller Renamed';

/** Table owner with the Sales owner's sign-in, as inside a definer command. */
const asCommand = async () => {
  await resetActor(db);
  await owner(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(OWNER))]);
};
const flagOn = () => owner(`select set_config('authz.passenger_draft', 'on:' || txid_current()::text, true)`);
const flagOff = () => owner(`select set_config('authz.passenger_draft', '', true)`);

/**
 * A hotel and a visa for four accepted people, then the draft of a change or of a fix.
 * Passenger 4 is a child with a date of birth: 7 at the start of the trip, 8 two days later.
 */
async function draftOf(kind: Kind): Promise<Draft> {
  const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
  await resetActor(db);
  await owner(`update public.traveller_identities x set date_of_birth = ($2::date + 2 - interval '8 years')::date
    from public.deal_travellers t where t.id = x.traveller_id and t.deal_id = $1 and t.seq = 4`, [DEAL, TRIP.start]);
  const d = { kind, baseId: b.versionId, itemIds: b.itemIds, hotelTask: h.taskOf(b, 'hotel') };
  if (kind === 'change') {
    await h.supplierBooked(d.hotelTask);
    const cr = await h.requestChange({ itemIds: b.itemIds });
    return { ...d, versionId: (await h.openChange(cr.changeRequestId)).versionId, changeId: cr.changeRequestId };
  }
  await one(ACC, SQL.reviewReturn, [b.versionId, REASON, rid()]);
  return { ...d, versionId: (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId])).versionId, changeId: '' };
}

/** Everything stored about the passengers of the Deal: whole rows, every column. */
async function state() {
  await resetActor(db);
  const rows = async (sql: string) => (await owner<{ j: Record<string, unknown> }>(sql, [DEAL])).map((r) => r.j);
  return {
    passengers: await rows(`select jsonb_object_agg(k, v::text) as j from public.deal_travellers t, jsonb_each(to_jsonb(t)) as e(k, v)
      where t.deal_id = $1 group by t.id, t.seq order by t.seq`),
    passports: await rows(`select jsonb_object_agg(k, v::text) as j from public.traveller_identities t, jsonb_each(to_jsonb(t)) as e(k, v)
      where t.deal_id = $1 group by t.traveller_id order by t.traveller_id`),
    files: await rows(`select jsonb_object_agg(k, v::text) as j from public.traveller_id_proofs t, jsonb_each(to_jsonb(t)) as e(k, v)
      where t.deal_id = $1 group by t.id order by t.id`),
  };
}
type State = Awaited<ReturnType<typeof state>>;
const filesOf = (s: State, ids: string[]) => s.files.filter((f) => ids.includes(JSON.parse(f.id as string) as string));
const idsOf = (s: State) => s.files.map((f) => JSON.parse(f.id as string) as string);
const images = async () => {
  await resetActor(db);
  return (await owner<{ i: string }>(`select seq || ':' || kind || case when name_changed then ':name' else '' end as i
    from authz.booking_draft_passenger_images where deal_id = $1 order by seq`, [DEAL])).map((r) => r.i);
};
const audits = async (action: string) => {
  await resetActor(db);
  return owner<{ target_type: string; target_id: string; details: Record<string, unknown> }>(
    'select target_type, target_id, details from public.audit_events where action = $1 order by occurred_at, id', [action]);
};
const versionOf = async (id: string) => {
  await resetActor(db);
  return (await owner<{ status: string; version_no: number }>('select status, version_no from public.booking_versions where id = $1', [id]))[0]!;
};
/** Status, removal reason and draft of each ID file, by number. */
const fileList = async () => {
  await resetActor(db);
  return (await owner<{ f: string }>(`select traveller_seq || ':' || status || coalesce(':' || removed_reason, '')
      || case when draft_version_id is not null then ':draft' else '' end as f
    from public.traveller_id_proofs where deal_id = $1 order by 1`, [DEAL])).map((r) => r.f);
};
const LIVE_IMAGES = ['1:touched:name', '2:touched:name', '4:touched', '5:added'];

/**
 * The edits of one draft: passenger 1 renamed, 2 removed, 3 left alone, a need noted for 4,
 * 5 added. Written as table owner, with the images of the four.
 */
async function edit(d: Draft): Promise<void> {
  await asCommand();
  await flagOn();
  for (const seq of [1, 2, 4]) {
    await owner('select authz.draft_passenger_image_take(v, $2) from public.booking_versions v where v.id = $1', [d.versionId, seq]);
  }
  await owner('delete from public.service_item_travellers where booking_version_id = $1 and traveller_seq = 2', [d.versionId]);
  await owner('delete from public.deal_travellers where deal_id = $1 and seq = 2', [DEAL]);
  await owner('update public.deal_travellers set full_name = $2 where deal_id = $1 and seq = 1', [DEAL, RENAMED]);
  await owner(`update public.deal_travellers set special_needs = 'Synthetic need' where deal_id = $1 and seq = 4`, [DEAL]);
  await owner(`insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
    select id, legal_entity_id, 5, 'Synthetic Traveller Five', 'adult' from public.deals where id = $1`, [DEAL]);
  await owner(`insert into authz.booking_draft_passenger_images (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, created_by)
    select $1::uuid, t.deal_id, t.legal_entity_id, t.seq, 'added', t.id, $3::uuid from public.deal_travellers t where t.deal_id = $2 and t.seq = 5`,
  [d.versionId, DEAL, OWNER.userId]);
  await owner('update authz.booking_draft_passenger_images set name_changed = true where deal_id = $1 and seq in (1, 2)', [DEAL]);
  await flagOff();
  expect(await images()).toEqual(LIVE_IMAGES);
}
/** A new ID file for the renamed and for the added passenger, attached in the draft. */
async function attach(d: Draft): Promise<string[]> {
  const added = [await h.storeIdProof(OWNER, DEAL, 1), await h.storeIdProof(OWNER, DEAL, 5)];
  await resetActor(db);
  await owner('update public.traveller_id_proofs set draft_version_id = $1 where id = any($2::uuid[])', [d.versionId, added]);
  return added;
}
/** The rest of a complete draft: passport details of the added passenger and who uses each service. */
async function complete(d: Draft): Promise<void> {
  await h.saveIdentity(OWNER, DEAL, 5, 0, { dateOfBirth: '1990-05-17', nationality: 'Indian', passportNumber: `Z${1000005}`, passportExpiry: '2030-01-31' });
  for (const item of d.itemIds) await h.saveParticipation(OWNER, item, d.versionId, await rv(d), [1, 3, 4, 5]);
}
const rv = async (d: Draft) => {
  await resetActor(db);
  return h.versionRv(d.versionId);
};
async function submitFix(d: Draft): Promise<void> {
  await one(OWNER, SQL.classify, [d.versionId, await rv(d), 'customer_material']);
  await h.storeEvidence(OWNER, d.versionId, 'acceptance_message', 'd'.repeat(64));
  const ready = await h.readiness(OWNER, d.versionId);
  expect(ready.issues).toEqual([]);
  expect((await h.confirm(OWNER, d.versionId, ready.contentHash)).outcome).toBe('revised');
}
/** The change with another room type, sent to the Manager. */
async function send(d: Draft): Promise<void> {
  await h.editHotel(d.itemIds[0]!, d.versionId, await rv(d));
  await resend(d);
}
async function resend(d: Draft): Promise<void> {
  await resetActor(db);
  const [r] = await owner<{ ids: string[] }>('select authz.cr_changed_item_ids($1) as ids', [d.versionId]);
  await h.submitChange(d.changeId, r!.ids);
}
const statusOf = async (d: Draft) => {
  await resetActor(db);
  return (await h.crRow(d.changeId)).status;
};
/** The Manager approves; the change waits for the hotel's supplier. */
async function approve(d: Draft) {
  await h.decideChange(d.changeId, 'approve');
  expect(await statusOf(d)).toBe('approved');
  const [asked] = await h.reconfirmations(d.changeId);
  return asked!;
}
const DISCARD = 'select public.booking_discard_draft($1, $2) as r';
const discard = async (d: Draft) => one(OWNER, DISCARD, [d.versionId, await rv(d)]);

describe.each<Kind>(['fix', 'change'])('a %s that goes through', (kind) => {
  it("the draft's list is the accepted one; replaced and removed passengers' files go, the draft's files stay", async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      const before = await state();
      await edit(d);
      const added = await attach(d);
      await complete(d);
      if (kind === 'fix') {
        await submitFix(d);
      } else {
        await send(d);
        const asked = await approve(d);
        expect(await images(), 'an approved change waits').toEqual(LIVE_IMAGES);
        await h.recordReconfirm(asked.id, d.hotelTask, { newRatePaise: '10000000' });
        expect(await statusOf(d)).toBe('applied');
      }
      const v = await versionOf(d.versionId);
      expect(v.status).toBe('confirmed');
      expect(await images()).toEqual([]);
      expect(await fileList()).toEqual(['1:removed:traveller_changed', '1:stored', '2:removed:traveller_removed', '3:stored', '4:stored', '5:stored']);
      const now = await state();
      expect(filesOf(now, added).map((f) => [f.status, f.draft_version_id])).toEqual([['"stored"', 'null'], ['"stored"', 'null']]);
      expect((await h.passengers(d.versionId)).accepted).toEqual([`1:${RENAMED}`, '3:Synthetic Traveller Three', '4:Synthetic Traveller Four',
        '5:Synthetic Traveller Five']);
      expect((await h.passengers(d.versionId)).live).toEqual((await h.passengers(d.versionId)).accepted);
      expect(now.passengers[1]).toEqual(before.passengers[2]);
      expect(await audits('booking.passenger_images_settled')).toEqual([{ target_type: 'booking_version', target_id: d.versionId, details: {
        dealId: DEAL, versionNo: v.version_no, outcome: 'applied', touched: 3, added: 1, nameChanged: 2, acceptedFilesRemoved: 2, draftFilesKept: 2 } }]);
      expect((await audits('booking.id_proof_detached')).map((r) => r.details.reason).sort()).toEqual(['traveller_changed', 'traveller_removed']);
      expect(await audits('booking.passengers_restored')).toEqual([]);
    });
  });
});

describe('a draft that is given up', () => {
  const ways: Array<{ way: string; kind: Kind; end: (d: Draft) => Promise<unknown>; closed?: string }> = [
    { way: 'a fix that is discarded', kind: 'fix', end: discard },
    { way: 'a change withdrawn before it is sent', kind: 'change', end: (d) => h.withdraw(d.changeId, OWNER), closed: 'withdrawn' },
    { way: 'a change withdrawn after the approval', kind: 'change', closed: 'withdrawn', end: async (d) => {
      await complete(d);
      await send(d);
      await approve(d);
      await h.withdraw(d.changeId, OWNER);
    } },
    { way: 'a change the supplier answers "not possible"', kind: 'change', closed: 'not_possible', end: async (d) => {
      await complete(d);
      await send(d);
      const asked = await approve(d);
      await one(PURCHASE, SQLB.reconfirmRefuse, [asked.id, asked.row_version, REASON, rid()]);
    } },
  ];
  it.each(ways)('$way: every passenger, passport and accepted file is as before, in every column', async ({ kind, end, closed }) => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      const before = await state();
      expect([before.passengers.length, before.passports.length, before.files.length]).toEqual([4, 4, 4]);
      await edit(d);
      const added = await attach(d);
      await end(d);
      if (closed) expect(await statusOf(d)).toBe(closed);
      const v = await versionOf(d.versionId);
      expect(v.status).toBe('discarded');
      expect(await images()).toEqual([]);
      const now = await state();
      expect(now.passengers).toEqual(before.passengers);
      expect(now.passports).toEqual(before.passports);
      expect(filesOf(now, idsOf(before))).toEqual(before.files);
      expect(before.files.every((f) => f.status === '"stored"')).toBe(true);
      expect(await fileList()).toEqual(['1:removed:traveller_changed:draft', '1:stored', '2:stored', '3:stored', '4:stored', '5:removed:traveller_removed:draft']);
      expect(filesOf(now, added)).toHaveLength(2);
      expect(await audits('booking.passengers_restored')).toEqual([{ target_type: 'booking_version', target_id: d.versionId, details: {
        dealId: DEAL, versionNo: v.version_no, outcome: 'given_up', restored: 3, addedRemoved: 1, draftFilesRemoved: 2 } }]);
      expect(await audits('booking.passenger_images_settled')).toEqual([]);
    });
  });

  it('a child without an image keeps the age worked out for the moved trip; everything else is as before', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      const before = await state();
      const ages = (s: State) => s.passengers.map((p) => p.age_years);
      expect(ages(before)).toEqual(['null', 'null', 'null', '7']);
      await asCommand();
      await owner('select authz.draft_passenger_image_take(v, 1) from public.booking_versions v where v.id = $1', [d.versionId]);
      const moved = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
      await one(OWNER, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
        [d.versionId, await rv(d), JSON.stringify({ ...TRIP, start: moved(TRIP.start), end: moved(TRIP.end) })]);
      await discard(d);
      const now = await state();
      expect(ages(now)).toEqual(['null', 'null', 'null', '8']);
      const plain = (s: State) => s.passengers.map((p) => (p.seq === '4' ? { ...p, age_years: null, updated_at: null } : p));
      expect(plain(now)).toEqual(plain(before));
      expect([now.passports, now.files]).toEqual([before.passports, before.files]);
    });
  });

  it('another passenger row at the number of an image: refused, and nothing changes', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      await edit(d);
      await attach(d);
      await replaceFirst();
      const before = await state();
      await h.refusedHint(OWNER, DISCARD, [d.versionId, await rv(d)], 'not_ready', /^passenger_restore$/, '55000');
      expect(await state()).toEqual(before);
      expect(await images()).toEqual(LIVE_IMAGES);
      expect((await versionOf(d.versionId)).status).toBe('draft');
      expect(await audits('booking.passengers_restored')).toEqual([]);
    });
  });

  it('a draft without an image or a draft file is closed as before, with no passenger history row', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      const before = await state();
      await discard(d);
      expect(await state()).toEqual(before);
      expect(await audits('booking.passengers_restored')).toEqual([]);
    });
  });
});

/** Another person's row at number 1 (a state no command makes; set as table owner). */
async function replaceFirst(): Promise<void> {
  await asCommand();
  await flagOn();
  await owner('delete from public.deal_travellers where deal_id = $1 and seq = 1', [DEAL]);
  await owner(`insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
    select id, legal_entity_id, 1, 'Synthetic Other Person', 'adult' from public.deals where id = $1`, [DEAL]);
  await flagOff();
}

describe('a draft that stays open', () => {
  it('a change returned by the Manager keeps the draft, its images and its files', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('change');
      await edit(d);
      await attach(d);
      await complete(d);
      await send(d);
      const before = await state();
      await h.decideChange(d.changeId, 'return');
      expect(await statusOf(d)).toBe('returned');
      expect(await state()).toEqual(before);
      expect(await images()).toEqual(LIVE_IMAGES);
      expect((await versionOf(d.versionId)).status).toBe('draft');
    });
  });

  it('an approved trip cancellation leaves the draft and its images', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      await edit(d);
      const before = await state();
      const c = await one<{ cancellationId: string; rowVersion: number }>(MANAGER, SQL2.cancelOpen, [DEAL, REASON, rid()]);
      await one(MANAGER, SQL2.cancelDecide, [c.cancellationId, 'approve', null, c.rowVersion, rid()]);
      await resetActor(db);
      expect(await owner('select status from public.deal_cancellations where deal_id = $1', [DEAL])).toEqual([{ status: 'approved' }]);
      expect(await state()).toEqual(before);
      expect(await images()).toEqual(LIVE_IMAGES);
      expect((await versionOf(d.versionId)).status).toBe('draft');
    });
  });
});

/** SYNTHETIC FIXTURE STEP: the Deal counts as imported, then the sync removes it (the one removal path). */
async function removeDeal(): Promise<void> {
  await resetActor(db);
  await db.exec('alter table public.deals drop constraint deals_provenance');
  await db.exec('alter table public.deals drop constraint deals_source_assigned_by_provenance');
  await db.exec('alter table public.deal_commercials drop constraint deal_commercials_synthetic_parent');
  await owner(`update public.deals set is_synthetic = false, source_system = 'bitrix', source_portal = 'SYNTHETIC_MEMBER_0001',
    source_deal_id = 990001, source_assigned_by_id = 101 where id = $1`, [DEAL]);
  expect(await owner(`select authz.remove_bitrix_deals(array[$1]::uuid[], 'pipeline_not_eligible') as n`, [DEAL])).toEqual([{ n: 1 }]);
  expect(await owner('select removed_at is not null as removed from public.deals where id = $1', [DEAL])).toEqual([{ removed: true }]);
}
const sweep = async () => {
  await resetActor(db);
  return (await owner<{ r: Record<string, number> }>('select authz.draft_passenger_images_sweep() as r'))[0]!.r;
};

describe('a Deal removed by the sync', () => {
  it.each<{ kind: Kind; sent: boolean }>([{ kind: 'fix', sent: false }, { kind: 'change', sent: false }, { kind: 'change', sent: true }])(
    'the accepted passengers come back and the draft stays a draft ($kind, sent to the Manager: $sent)', async ({ kind, sent }) => {
      await asOwner(db, async () => {
        const d = await draftOf(kind);
        const before = await state();
        await edit(d);
        await attach(d);
        if (sent) {
          await complete(d);
          await send(d);
        }
        await removeDeal();
        const now = await state();
        expect(now.passengers).toEqual(before.passengers);
        expect(now.passports).toEqual(before.passports);
        expect(filesOf(now, idsOf(before))).toEqual(before.files);
        expect(await images()).toEqual([]);
        expect((await fileList()).filter((f) => f.endsWith(':draft'))).toEqual(['1:removed:traveller_changed:draft', '5:removed:traveller_removed:draft']);
        const v = await versionOf(d.versionId);
        expect(v.status).toBe('draft');
        expect((await audits('booking.passengers_restored')).map((r) => r.details)).toEqual([{ dealId: DEAL, versionNo: v.version_no,
          outcome: 'deal_removed', restored: 3, addedRemoved: 1, draftFilesRemoved: 2 }]);
        expect(await owner(`select coalesce(current_setting('tripnavigate.change_apply', true), '') as a,
          coalesce(current_setting('authz.passenger_draft', true), '') as f`)).toEqual([{ a: '', f: '' }]);
      });
    });

  it('a restore that fails is written to the history and the removal finishes; the nightly step tries again', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      const before = await state();
      await edit(d);
      await replaceFirst();
      const held = await state();
      await removeDeal();
      expect(await state()).toEqual(held);
      expect(await images()).toEqual(LIVE_IMAGES);
      const failed = { target_type: 'booking_version', target_id: d.versionId };
      expect(await audits('booking.passenger_restore_failed')).toEqual([{ ...failed, details: { source: 'deal_removed', sqlState: '55000' } }]);
      expect(await sweep()).toEqual({ restored: 0, failed: 1, reported: 0, openVersions: 1 });
      expect((await audits('booking.passenger_restore_failed'))[1]).toEqual({ ...failed, details: { source: 'nightly', sqlState: '55000' } });
      await owner('delete from public.deal_travellers where deal_id = $1 and seq = 1', [DEAL]);
      expect(await sweep()).toEqual({ restored: 1, failed: 0, reported: 0, openVersions: 0 });
      const now = await state();
      expect([now.passengers, now.passports, now.files]).toEqual([before.passengers, before.passports, before.files]);
      expect((await versionOf(d.versionId)).status).toBe('draft');
    });
  });
});

describe('the nightly step', () => {
  const prune = async () => {
    await resetActor(db);
    return (await owner<{ r: Record<string, unknown> }>('select authz.prune_machine_logs() as r'))[0]!.r;
  };
  it('runs with the nightly prune: a draft that has held images for more than 30 days gets one history row; the answers stay as they were', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      await edit(d);
      const KEYS = ['cronRuns', 'cutoff', 'dispatches', 'more', 'phoneSearches', 'retentionDays', 'status', 'workerRuns'];
      expect(Object.keys(await prune()).sort()).toEqual(KEYS);
      expect(await audits('booking.passenger_images_old')).toEqual([]);
      // SYNTHETIC FIXTURE STEP: the first image was taken 31 days ago (its time is guarded, so the guard is off here).
      await db.exec('set local session_replication_role = replica');
      await owner(`update authz.booking_draft_passenger_images set created_at = now() - interval '31 days' where deal_id = $1 and seq = 1`, [DEAL]);
      await db.exec('set local session_replication_role = origin');
      const before = await state();
      expect(Object.keys(await prune()).sort()).toEqual(KEYS);
      await owner('delete from public.integration_sync_schedule');
      expect(await prune()).toEqual({ status: 'no_policy' });
      const v = await versionOf(d.versionId);
      expect(await audits('booking.passenger_images_old')).toEqual([{ target_type: 'booking_version', target_id: d.versionId,
        details: { dealId: DEAL, versionNo: v.version_no, images: 4, oldestDays: 31 } }]);
      expect(await images()).toEqual(LIVE_IMAGES);
      expect(await state()).toEqual(before);
    });
  });
});

describe('the settle itself', () => {
  it('knows three outcomes, leaves a first draft alone and never waits for a draft of a removed Deal', async () => {
    await asOwner(db, async () => {
      const first = await h.draft([HOTEL_ITEM, VISA_ITEM]);
      await resetActor(db);
      const settle = (outcome: string | null) => owner('select authz.draft_passengers_settle($1, $2) as r', [first.versionId, outcome]);
      for (const outcome of ['applied', 'given_up', 'deal_removed']) expect(await settle(outcome)).toEqual([{ r: { settled: false } }]);
      for (const outcome of ['other', null]) await expectDbError(db, () => settle(outcome), { code: '22023', message: /^invalid_input$/ });
      expect(await owner(`select prosrc ~ 'for update skip locked' as skips from pg_proc where oid = 'authz.draft_passengers_settle(uuid, text)'::regprocedure`))
        .toEqual([{ skips: true }]);
    });
  });
});
