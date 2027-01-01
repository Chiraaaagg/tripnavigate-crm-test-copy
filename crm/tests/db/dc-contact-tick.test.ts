import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { CHECKLIST_SQL, DEAL, OWNER } from './b1-support';
import { CONTACT, b11Helpers } from './b11-support';
import { SQL3, WORKER, acc3Helpers } from './acc3-support';

/**
 * Declutter DC0 (DB-L), migration 20261214000200_dc_contact_tick_readiness:
 * the booking contact needs no "contact confirmed" tick before Book now.
 *
 *   - authz.booking_issues and public.intake_checklist never return
 *     contact_not_confirmed; every other code stays (contact_missing,
 *     billing_unverified, prefill_unchecked ...).
 *   - A draft whose contact is not ticked is ready and confirms.
 *   - The column and the commands that store the tick are unchanged.
 *   - Not behind a switch: the same with the three DC switches Off.
 *   - Customer messages (owner decision 24 Nov 2026): a saved booking contact
 *     counts as confirmed, so messages queue and STOP / START replies find the
 *     Deal without the tick; a Deal without a saved contact is still no_contact.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = b11Helpers(() => db);
const { one, owner, readiness, confirm, saveContacts } = h;

type Checklist = { items: Array<{ code: string; blocking: boolean; owner: string }>; canConfirm: boolean };
const checklist = (deal: string = DEAL) => one<Checklist>(OWNER, CHECKLIST_SQL, [deal]);
const rowVersion = async (versionId: string) =>
  (await owner<{ row_version: number }>('select row_version from public.booking_versions where id = $1', [versionId]))[0]!.row_version;

describe('readiness without the contact tick', () => {
  it('an unticked contact is ready: no contact_not_confirmed in readiness or the checklist; the draft confirms', async () => {
    await asOwner(db, async () => {
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel']);
      await saveContacts(OWNER, ready.versionId, await rowVersion(ready.versionId), { ...CONTACT, contactConfirmed: false });
      expect(await owner('select contact_confirmed from public.booking_version_contacts where booking_version_id = $1', [ready.versionId]))
        .toEqual([{ contact_confirmed: false }]);
      for (const k of ['package_single_approval', 'payments_tracking', 'receipt_one_person']) {
        expect((await owner<{ on: boolean }>('select authz.dc_switch_on($1) as on', [k]))[0]!.on, k).toBe(false);
      }

      const r = await readiness(OWNER, ready.versionId);
      expect(r.issues).toEqual([]);
      const [direct] = await owner<{ issues: string[] }>('select authz.booking_issues($1) as issues', [ready.versionId]);
      expect(direct!.issues).not.toContain('contact_not_confirmed');
      const list = await checklist();
      expect(list.items.map((i) => i.code)).not.toContain('contact_not_confirmed');
      expect(list.canConfirm).toBe(true);
      // Other codes stay: the billing check is still a non-blocking Accounts row.
      expect(list.items.find((i) => i.code === 'billing_unverified')).toMatchObject({ blocking: false, owner: 'accounts' });

      const done = await confirm(OWNER, ready.versionId, r.contentHash);
      expect(done.taskIds!.length).toBeGreaterThan(0);
    });
  });

  it('a missing contact still blocks (contact_missing is unchanged)', async () => {
    await asOwner(db, async () => {
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel']);
      await owner('alter table public.booking_version_contacts disable trigger user');
      await owner('delete from public.booking_version_contacts where booking_version_id = $1', [ready.versionId]);
      await owner('alter table public.booking_version_contacts enable trigger user');
      expect((await readiness(OWNER, ready.versionId)).issues).toContain('contact_missing');
      const list = await checklist();
      expect(list.items.find((i) => i.code === 'contact_missing')).toMatchObject({ blocking: true });
      expect(list.items.map((i) => i.code)).not.toContain('contact_not_confirmed');
      expect(list.canConfirm).toBe(false);
    });
  });
});

describe('the two re-created functions', () => {
  it('no longer name contact_not_confirmed; the checklist still names prefill_unchecked and billing_unverified', async () => {
    const rows = await db.query<{ name: string; src: string }>(
      `select n.nspname || '.' || p.proname as name, p.prosrc as src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'authz' and p.proname = 'booking_issues') or (n.nspname = 'public' and p.proname = 'intake_checklist')`);
    expect(rows.map((r) => r.name).sort()).toEqual(['authz.booking_issues', 'public.intake_checklist']);
    for (const r of rows) {
      expect(r.src, r.name).not.toContain('contact_not_confirmed');
      expect(r.src, r.name).toContain('contact_missing');
    }
    const list = rows.find((r) => r.name === 'public.intake_checklist')!.src;
    expect(list).toContain('prefill_unchecked');
    expect(list).toContain('billing_unverified');
    expect(list).toContain('gstin_missing');
  });

  it('keep their attributes: security definer, empty search_path, stable', async () => {
    const rows = await db.query<{ name: string; secdef: boolean; config: string[] | null; volatile: string }>(
      `select n.nspname || '.' || p.proname as name, p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatile
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'authz' and p.proname = 'booking_issues') or (n.nspname = 'public' and p.proname = 'intake_checklist')`);
    for (const r of rows) expect(r, r.name).toMatchObject({ secdef: true, config: ['search_path=""'], volatile: 's' });
  });
});

describe('customer messages: a saved contact counts as confirmed', () => {
  const m = acc3Helpers(() => db);
  const ENQ_PARAMS = { customerName: 'Synthetic Contact', dealReference: 'SYN-DEL-001', amountPaise: '2500000', balancePaise: '0' };
  const uniqueMobile = () => `60000${String(Math.floor(Math.random() * 100000)).padStart(5, '0')}`;

  /** Approved booking on DEAL, live, every message switch On; the confirmed contact's tick removed (owner SQL, guards off). */
  async function liveUnticked(mobile?: string): Promise<string> {
    await m.approvedBooking();
    await m.liveDeal();
    await m.messagesOn();
    const [v] = await owner<{ id: string }>(
      `select id from public.booking_versions where deal_id = $1 and status = 'confirmed' order by version_no desc limit 1`, [DEAL]);
    await owner('alter table public.booking_version_contacts disable trigger user');
    await owner(
      `update public.booking_version_contacts set contact_confirmed = false, confirmed_by = null, confirmed_at = null,
              mobile = coalesce($2, mobile)
       where booking_version_id = $1`, [v!.id, mobile ?? null]);
    await owner('alter table public.booking_version_contacts enable trigger user');
    expect(await owner('select contact_confirmed from public.booking_version_contacts where booking_version_id = $1', [v!.id]))
      .toEqual([{ contact_confirmed: false }]);
    return v!.id;
  }

  it('an unticked saved contact gets messages on both channels; the Deal card reports the contact as confirmed', async () => {
    await asOwner(db, async () => {
      await liveUnticked();
      const [c] = await owner<{ confirmed: boolean; email: string | null; mobile: string | null }>(
        'select confirmed, email, mobile from authz.cmsg_contact($1)', [DEAL]);
      expect(c).toMatchObject({ confirmed: true });
      expect(c!.email ?? c!.mobile).not.toBeNull();
      await m.enqueue(DEAL, 'payment_received', 'dc:saved-contact', ENQ_PARAMS);
      const rows = (await m.messages(DEAL, 'payment_received')).filter((r) => r.event_key === 'dc:saved-contact');
      expect(rows.map((r) => r.channel).sort()).toEqual(['email', 'whatsapp']);
      for (const r of rows) expect(r.skip_reason, r.channel).not.toBe('no_contact');
      expect(rows.every((r) => r.status === 'queued')).toBe(true);
      const card = await m.one<{ contactConfirmed: boolean }>(OWNER, SQL3.dealMessages, [DEAL]);
      expect(card.contactConfirmed).toBe(true);
    });
  });

  it('a Deal without a saved booking contact is still no_contact', async () => {
    await asOwner(db, async () => {
      await m.liveDeal();
      await m.messagesOn(['payment_received']);
      await m.enqueue(DEAL, 'payment_received', 'dc:no-contact', ENQ_PARAMS);
      const rows = (await m.messages(DEAL, 'payment_received')).filter((r) => r.event_key === 'dc:no-contact');
      expect(rows.map((r) => `${r.channel}:${r.status}/${r.skip_reason}`).sort()).toEqual(['email:skipped/no_contact', 'whatsapp:skipped/no_contact']);
      const [c] = await owner<{ confirmed: boolean; email: string | null; mobile: string | null }>(
        'select confirmed, email, mobile from authz.cmsg_contact($1)', [DEAL]);
      expect(c).toEqual({ confirmed: false, email: null, mobile: null });
    });
  });

  it('STOP and START replies find the Deal by an unticked saved contact mobile', async () => {
    await asOwner(db, async () => {
      const MOBILE = uniqueMobile();
      await liveUnticked(MOBILE);
      expect((await owner<{ mobile: string | null }>('select mobile from authz.cmsg_contact($1)', [DEAL]))[0]!.mobile).toBe(MOBILE);
      await m.enqueue(DEAL, 'payment_received', 'dc:stop', ENQ_PARAMS);
      const stop = await m.one<{ outcome: string; deals: number }>(WORKER, SQL3.eventRecord, ['interakt', `dc-stop-${MOBILE}`, null, 'inbound_stop', null, MOBILE]);
      expect(stop).toMatchObject({ outcome: 'recorded', deals: 1 });
      const rows = (await m.messages(DEAL, 'payment_received')).filter((r) => r.event_key === 'dc:stop');
      expect(rows.find((r) => r.channel === 'whatsapp')!.status).toBe('stopped');
      expect(rows.find((r) => r.channel === 'email')!.status).toBe('queued');
      const start = await m.one<{ outcome: string; deals: number }>(WORKER, SQL3.eventRecord, ['interakt', `dc-start-${MOBILE}`, null, 'inbound_start', null, MOBILE]);
      expect(start).toMatchObject({ outcome: 'recorded', deals: 1 });
      expect((await owner<{ r: string | null }>('select restarted_at::text as r from public.customer_whatsapp_optouts where mobile = $1',
        [MOBILE]))[0]!.r).not.toBeNull();
    });
  });

  it('the replaced message functions keep their attributes and no longer test contact_confirmed', async () => {
    const rows = await db.query<{ name: string; src: string; secdef: boolean; config: string[] | null }>(
      `select n.nspname || '.' || p.proname as name, p.prosrc as src, p.prosecdef as secdef, p.proconfig as config
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'authz' and p.proname = 'cmsg_contact') or (n.nspname = 'public' and p.proname = 'customer_message_event_record')`);
    expect(rows.map((r) => r.name).sort()).toEqual(['authz.cmsg_contact', 'public.customer_message_event_record']);
    for (const r of rows) {
      expect(r, r.name).toMatchObject({ secdef: true, config: ['search_path=""'] });
      expect(r.src, r.name).not.toContain('contact_confirmed');
    }
  });
});
