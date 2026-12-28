import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, expectDbError, migrationFiles, resetActor } from '../helpers/db';
import { TRAVELLERS } from './acc-support';
import { ACC, DEAL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SQLB, U, VISA_ITEM, rid } from './acc3-relb-support';
import { auditHelpers } from './audit-support';

/**
 * Batch 1 release 2, package R (supabase/rollback/20261228000900_b1r2_rollback.sql):
 * the script that puts the replaced functions back. It is applied nowhere.
 *   1. The file: its place, and that it holds a guard and function bodies only.
 *   2. The catalogue, in a database of this file that holds the migrations up to
 *      20261227000300, then release 2, then the script run as it stands. Every
 *      function, owner, grant, setting, trigger, table and policy is compared.
 *   3. The commands, in the shared test database, each in one rolled-back transaction.
 * Synthetic data only.
 */

const BEFORE = '20261227000300';
const LAST = '20261228000700';
const SCRIPT_PATH = join(import.meta.dirname, '..', '..', 'supabase', 'rollback', '20261228000900_b1r2_rollback.sql');
const script = readFileSync(SCRIPT_PATH, 'utf8');
const versionOf = (file: string) => basename(file).slice(0, 14);
const release = migrationFiles().filter((f) => versionOf(f) > BEFORE && versionOf(f) <= LAST);

/** The functions release 2 replaces, by name, and those it adds. */
const releaseSql = release.map((f) => readFileSync(f, 'utf8')).join('\n');
const named = (sql: string, start: RegExp) => [...sql.matchAll(start)].map((m) => m[1]!).sort();
const REPLACED = named(releaseSql, /^create or replace function ([a-z0-9_.]+)\(/gm);
const ADDED = named(releaseSql, /^create function ([a-z0-9_.]+)\(/gm);
/** Contract section 9: notices of the kind may exist, so the kind, its link and its reading rule stay. */
const KEPT = ['authz.notice_kinds', 'authz.notice_link', 'authz.notice_row_visible'];
/** Two of the added functions are second signatures of commands the script restores; it rebuilds them, so the release 2 app keeps working. */
const REBUILT = ['public.traveller_id_proof_begin', 'public.traveller_identity_save'];
const RESTORED = named(script, /^create or replace function ([a-z0-9_.]+)\(/gm);

describe('the file', () => {
  it('is no migration, and release 2 is the six files it undoes', () => {
    expect(migrationFiles().map((f) => basename(f)).filter((f) => f.includes('rollback'))).toEqual([]);
    expect(release.map(versionOf)).toEqual(['20261228000100', '20261228000300', '20261228000400', '20261228000500', '20261228000600', '20261228000700']);
  });

  it('restores every function release 2 replaces, except the three of the notice kind, and rebuilds the two second signatures', () => {
    expect(REPLACED).toHaveLength(29);
    expect(ADDED).toHaveLength(11);
    expect(ADDED.filter((f) => f.startsWith('public.'))).toEqual(REBUILT);
    expect(RESTORED).toEqual([...REPLACED.filter((f) => !KEPT.includes(f)), ...REBUILT].sort());
  });

  it('holds the guard first and function bodies after it, and no other statement', () => {
    const outside = script.replace(/^--.*$/gm, '').replace(/\$\$[\s\S]*?\$\$/g, '$$$$');
    const statements = outside.split(';').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
    expect(statements.slice(0, 3)).toEqual(['begin', "set local lock_timeout = '15s'", 'do $$']);
    expect(statements.at(-1)).toBe('commit');
    const rest = statements.slice(3, -1);
    expect(rest).toHaveLength(RESTORED.length);
    for (const s of rest) expect(s).toMatch(/^create or replace function (public|authz)\.[a-z0-9_]+\(.*as \$\$$/);
  });
});

type Row = Record<string, unknown> & { name: string };
/** The catalogue of the two schemas: one entry per object, whatever could change on it. */
const CATALOGUE = {
  functions: `select n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as name,
      pg_get_functiondef(p.oid) as definition, pg_get_userbyid(p.proowner) as owner, p.proacl::text as grants,
      p.proconfig::text as settings, obj_description(p.oid, 'pg_proc') as comment
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'authz') and p.prokind in ('f', 'p') order by 1`,
  triggers: `select n.nspname || '.' || c.relname || '.' || t.tgname as name, pg_get_triggerdef(t.oid) as definition, t.tgenabled::text as enabled
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal order by 1`,
  tables: `select n.nspname || '.' || c.relname as name, c.relkind::text as kind, pg_get_userbyid(c.relowner) as owner, c.relacl::text as grants,
      c.relrowsecurity as row_security, c.relforcerowsecurity as forced, c.reloptions::text as options,
      case when c.relkind = 'i' then pg_get_indexdef(c.oid) when c.relkind = 'v' then pg_get_viewdef(c.oid) end as definition
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'authz') and c.relkind in ('r', 'p', 'v', 'm', 'i', 'S') order by 1`,
  columns: `select n.nspname || '.' || c.relname || '.' || a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as required,
      a.attacl::text as grants, pg_get_expr(d.adbin, d.adrelid) as default_value
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where n.nspname in ('public', 'authz') and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped order by 1`,
  constraints: `select n.nspname || '.' || c.relname || '.' || k.conname as name, pg_get_constraintdef(k.oid) as definition
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'authz') order by 1`,
  policies: `select schemaname || '.' || tablename || '.' || policyname as name, permissive, roles::text as roles, cmd, qual, with_check
    from pg_policies order by 1`,
} as const;
type Part = keyof typeof CATALOGUE;
type Catalogue = Record<Part, Row[]> & { settings: Row[] };
type Query = <T>(sql: string) => Promise<T[]>;

async function catalogue(query: Query): Promise<Catalogue> {
  const out = { settings: [] } as unknown as Catalogue;
  for (const part of Object.keys(CATALOGUE) as Part[]) out[part] = await query<Row>(CATALOGUE[part]);
  // The rows of every settings table: no switch moves.
  for (const { name } of out.tables.filter((t) => t.kind === 'r' && t.name.endsWith('_settings'))) {
    out.settings.push({ name, rows: await query(`select to_jsonb(t)::text as row from ${name} t order by 1`) });
  }
  return out;
}
const functionName = (f: Row) => f.name.slice(0, f.name.indexOf('('));
/** The names of the entries that are new, gone or different. */
function changed(from: Row[], to: Row[]): string[] {
  const byName = (rows: Row[]) => new Map(rows.map((r) => [r.name, JSON.stringify(r)]));
  const [a, b] = [byName(from), byName(to)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((n) => a.get(n) !== b.get(n)).sort();
}

describe('the catalogue', () => {
  let pg: PGlite;
  let before: Catalogue;
  let applied: Catalogue;
  const query: Query = async <T,>(sql: string) => (await pg.query<T>(sql)).rows;
  /** Runs the script as it stands; a refusal leaves the open transaction to end here. */
  const run = async () => {
    try {
      await pg.exec(script);
      return null;
    } catch (error) {
      await pg.exec('rollback');
      return error as { code?: string; message: string };
    }
  };
  /** SYNTHETIC FIXTURE STEP: one committed row, without the triggers and keys that are not under test. */
  const asFixture = async (sql: string) => {
    await pg.exec(`set session_replication_role = replica; ${sql}; set session_replication_role = origin;`);
  };

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(readFileSync(join(import.meta.dirname, '..', 'helpers', 'supabase-shim.sql'), 'utf8'));
    // The defaults of a hosted project, so that the grants compared are not all empty ones.
    await pg.exec(`alter default privileges in schema public grant all on tables to service_role;
      alter default privileges in schema public grant execute on functions to service_role;`);
    for (const file of migrationFiles().filter((f) => versionOf(f) <= BEFORE)) await pg.exec(readFileSync(file, 'utf8'));
    before = await catalogue(query);
    for (const file of release) await pg.exec(readFileSync(file, 'utf8'));
    applied = await catalogue(query);
  }, 180_000);
  afterAll(async () => {
    await pg?.close();
  });

  it('release 2 changes the twenty-nine functions and adds eleven; the comparison sees each of them', () => {
    const names = changed(before.functions, applied.functions).map((n) => n.slice(0, n.indexOf('(')));
    expect(names).toEqual([...REPLACED, ...ADDED].sort());
    expect(before.settings.length).toBeGreaterThan(5);
    expect(before.functions.length).toBeGreaterThan(300);
  });

  it('stops while a passenger image exists, and changes nothing', async () => {
    await asFixture(`insert into authz.booking_draft_passenger_images (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, created_by)
      values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, 'added', gen_random_uuid(), gen_random_uuid())`);
    expect(await run()).toMatchObject({ code: '55000', message: expect.stringMatching(/^passenger images exist/) });
    expect(await catalogue(query)).toEqual(applied);
    expect(await query('select seq, kind from authz.booking_draft_passenger_images')).toEqual([{ seq: 1, kind: 'added' }]);
    await asFixture('delete from authz.booking_draft_passenger_images');
  });

  it.each(['stored', 'pending_upload', 'failed'])('stops while a draft file that is %s exists, and changes nothing', async (status) => {
    await asFixture(`insert into public.traveller_id_proofs (id, deal_id, legal_entity_id, traveller_id, traveller_seq, request_id, consent_by, consent_at,
        object_path, file_name, mime, size_bytes, sha256, status, uploaded_by, stored_at, draft_version_id)
      select i, d, e, t, 1, gen_random_uuid(), gen_random_uuid(), now(), e::text || '/' || d::text || '/' || t::text || '/' || i::text, 'synthetic.pdf', 'application/pdf',
        10, repeat('a', 64), '${status}', gen_random_uuid(), now(), gen_random_uuid()
      from (select gen_random_uuid() as i, gen_random_uuid() as d, gen_random_uuid() as e, gen_random_uuid() as t) x`);
    expect(await run()).toMatchObject({ code: '55000', message: expect.stringMatching(/^draft files exist/) });
    expect(await catalogue(query)).toEqual(applied);
    // A removed file keeps its draft and does not stop the script: one stays for the next test.
    await asFixture(`update public.traveller_id_proofs set status = 'removed', removed_reason = 'traveller_removed', removed_at = now()`);
  });

  it('runs once every image and draft file is settled: definitions, owners, grants, settings and triggers are as before release 2', async () => {
    expect(await query('select count(*)::int as n from public.traveller_id_proofs where draft_version_id is not null')).toEqual([{ n: 3 }]);
    expect(await run()).toBeNull();
    const after = await catalogue(query);

    // Each restored function, whole entry by whole entry.
    const known = new Set(before.functions.map((f) => f.name));
    const restored = (c: Catalogue) => c.functions.filter((f) => RESTORED.includes(functionName(f)) && known.has(f.name)
      && !(functionName(f) === 'public.purchase_task_reassign' && f.name.endsWith('(uuid, uuid, uuid)')));
    expect(restored(after)).toHaveLength(26);
    expect(restored(after)).toEqual(restored(before));
    // The two second signatures stay, with the owner, grants and settings release 2 gave them.
    const rebuilt = (c: Catalogue) => c.functions.filter((f) => REBUILT.includes(functionName(f)) && !known.has(f.name)).map((f) => ({ ...f, definition: '' }));
    expect(rebuilt(after)).toHaveLength(2);
    expect(rebuilt(after)).toEqual(rebuilt(applied));
    // Nothing else differs from before release 2 but what the script keeps.
    expect(changed(before.functions, after.functions).map((n) => n.slice(0, n.indexOf('(')))).toEqual([...ADDED, ...KEPT].sort());
    expect(changed(applied.functions, after.functions).map((n) => n.slice(0, n.indexOf('(')))).toEqual(RESTORED);

    // The script touches no table, trigger, policy or switch: they are as release 2 left them.
    for (const part of ['triggers', 'tables', 'columns', 'constraints', 'policies', 'settings'] as const) {
      expect(after[part], part).toEqual(applied[part]);
    }
    // And against the state before release 2, only its table and its column are more.
    const more = (part: Part) => changed(before[part], after[part]);
    const image = 'authz.booking_draft_passenger_images';
    expect(more('triggers')).toEqual([`${image}.booking_draft_passenger_images_a_guard`]);
    expect(more('policies')).toEqual([]);
    expect(changed(before.settings, after.settings)).toEqual([]);
    expect(more('columns').filter((n) => !n.startsWith(`${image}.`))).toEqual(['public.traveller_id_proofs.draft_version_id']);
    expect(more('constraints').filter((n) => !n.startsWith(`${image}.`))).toEqual(['public.traveller_id_proofs.traveller_id_proofs_draft_version_fkey']);
    expect(more('tables').filter((n) => !n.startsWith(image))).toEqual(['public.traveller_id_proofs_draft_version_idx']);
  });

  it('can run a second time with the same result', async () => {
    const once = await catalogue(query);
    expect(await run()).toBeNull();
    expect(await catalogue(query)).toEqual(once);
  });
});

describe('the commands', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db?.close();
  });
  const h = auditHelpers(() => db);
  const { one, owner } = h;

  /** The script inside the test's own transaction: without its begin and commit. */
  const inner = script.replace(/^(begin|commit);$/gm, '');
  const roll = async () => {
    await resetActor(db);
    await db.exec(inner);
  };
  const SAVE = 'select public.deal_travellers_save($1, $2, $3::jsonb) as r';
  const MOVE = 'select public.purchase_task_reassign($1, $2, $3, $4) as r';
  const [ONE, TWO, THREE, FOUR] = TRAVELLERS;
  const RENAMED = { ...ONE, fullName: 'Synthetic Traveller Renamed' };
  const accepted = () => h.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
  type Booked = Awaited<ReturnType<typeof accepted>>;
  const giveBack = (b: Booked) => one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, REASON, rid()]);
  const openFix = async (b: Booked) => (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId])).versionId;
  const rv = async (version: string) => {
    await resetActor(db);
    return h.versionRv(version);
  };
  const save = async (version: string, list: unknown[]) => h.saveTravellers(OWNER, DEAL, await rv(version), list);
  const discard = async (version: string) => one(OWNER, 'select public.booking_discard_draft($1, $2) as r', [version, await rv(version)]);
  const refusedSave = async (version: string, list: unknown[], hint: string) =>
    h.refusedHint(OWNER, SAVE, [DEAL, await rv(version), JSON.stringify(list)], 'traveller_identity_locked', new RegExp(`^${hint}$`), '55000');
  const rows = async (sql: string) => {
    await resetActor(db);
    return (await owner<{ v: string }>(sql, [DEAL])).map((r) => r.v);
  };
  const images = () => rows('select seq::text as v from authz.booking_draft_passenger_images where deal_id = $1 order by seq');
  const files = () => rows(`select traveller_seq || ':' || status || coalesce(':' || removed_reason, '')
      || case when draft_version_id is not null then ':draft' else '' end as v
    from public.traveller_id_proofs where deal_id = $1 order by 1`);
  const marked = () => rows(`select n.nspname || '.' || p.proname as v from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where $1::uuid is not null and p.prosrc like '%B1R2%' and n.nspname in ('public', 'authz') order by 1`);

  it('a fix that holds an image or a draft file stops the script; once it is discarded the script runs', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      await giveBack(b);
      const first = await openFix(b);
      await save(first, [ONE, TWO, FOUR]);
      expect(await images()).toEqual(['3']);
      const release2 = await marked();
      await expectDbError(db, roll, { code: '55000', message: /^passenger images exist/ });
      expect(await marked()).toEqual(release2);
      await discard(first);
      expect(await images()).toEqual([]);

      const second = await openFix(b);
      await h.storeIdProof(OWNER, DEAL, 1);
      expect(await files()).toEqual(['1:stored', '1:stored:draft', '2:stored', '3:stored', '4:stored']);
      await expectDbError(db, roll, { code: '55000', message: /^draft files exist/ });
      expect(await marked()).toEqual(release2);
      await discard(second);

      await roll();
      expect((await marked()).filter((n) => RESTORED.includes(n))).toEqual([]);
      const third = await openFix(b);
      await refusedSave(third, [ONE, TWO, FOUR], 'fix_draft');
    });
  });

  it('in a fix the release 1 answers are back: nobody is left out; a rename saves, takes no image and its files go', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      await roll();
      await giveBack(b);
      const fix = await openFix(b);
      await refusedSave(fix, [ONE, TWO, FOUR], 'fix_draft');
      await save(fix, [RENAMED, TWO, THREE, FOUR]);
      expect(await images()).toEqual([]);
      expect(await files()).toEqual(['1:removed:traveller_changed', '2:stored', '3:stored', '4:stored']);
      await h.storeIdProof(OWNER, DEAL, 1);
      expect(await files()).toEqual(['1:removed:traveller_changed', '1:stored', '2:stored', '3:stored', '4:stored']);
    });
  });

  it('the commands that name the passenger still work: the name on record saves, another name is not_found and writes nothing', async () => {
    await asOwner(db, async () => {
      await accepted();
      await roll();
      const BEGIN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7, $8) as r';
      const PASSPORT = 'select public.traveller_identity_save($1, $2, $3, $4::jsonb, $5) as r';
      const begin = (name: string | null) => h.attempt(OWNER, BEGIN, [DEAL, 1, rid(), 'id-file.jpg', 'image/jpeg', 2048, 'e'.repeat(64), name]);
      const held = async () => (await rows(`select x.row_version::text as v from public.traveller_identities x
        join public.deal_travellers t on t.id = x.traveller_id where t.deal_id = $1 and t.seq = 1`))[0]!;
      const passport = async (name: string | null) => h.attempt(OWNER, PASSPORT, [DEAL, 1, Number(await held()),
        JSON.stringify({ dateOfBirth: '1990-05-17', nationality: 'Nepali', passportNumber: 'SYNPASS1', passportExpiry: '2030-01-31' }), name]);
      const all = () => rows(`select to_jsonb(x)::text as v from public.traveller_identities x where x.deal_id = $1
        union all select to_jsonb(f)::text from public.traveller_id_proofs f where f.deal_id = $1
        union all select to_jsonb(v)::text from public.booking_versions v where v.deal_id = $1 order by 1`);
      const before = await all();
      const refused = { ok: false, error: 'not_found', code: 'P0002' };
      expect(await begin(RENAMED.fullName)).toMatchObject(refused);
      expect(await passport(RENAMED.fullName)).toMatchObject(refused);
      expect(await all()).toEqual(before);
      for (const name of [ONE!.fullName, null]) {
        expect(await begin(name)).toMatchObject({ ok: true });
        expect(await passport(name)).toMatchObject({ ok: true });
      }
    });
  });

  it('in a change the release 1 answers are back: an accepted passenger keeps their place and name', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      await roll();
      await h.supplierBooked(h.taskOf(b, 'hotel'));
      const cr = await h.requestChange({ itemIds: [b.itemIds[0]!] });
      const { versionId } = await h.openChange(cr.changeRequestId);
      await refusedSave(versionId, [ONE, TWO, FOUR], 'change_draft');
      await refusedSave(versionId, [RENAMED, TWO, THREE, FOUR], 'change_draft');
      expect(await files()).toEqual(['1:stored', '2:stored', '3:stored', '4:stored']);
    });
  });

  it('moved work writes no notice to the previous holder any more; one written before is still read', async () => {
    await asOwner(db, async () => {
      const other: Actor = { userId: U.salesAhmedabad };
      const b = await accepted();
      const task = h.taskOf(b, 'hotel');
      await h.supplierBooked(task);
      await h.addRole(other.userId!, 'purchase');
      await h.noticesOn();
      const away = async () => {
        await resetActor(db);
        return (await h.notices('task_moved_away')).map((n) => n.recipient_user_id);
      };
      const move = (from: Actor, to: Actor) => one<{ outcome: string }>(MANAGER, MOVE, [task, from.userId, to.userId, 'Synthetic: holiday cover']);
      expect(await move(PURCHASE, other)).toMatchObject({ outcome: 'created' });
      expect(await away()).toEqual([PURCHASE.userId]);
      await roll();
      expect(await move(other, PURCHASE)).toMatchObject({ outcome: 'created' });
      expect(await away()).toEqual([PURCHASE.userId]);
      expect((await h.inbox(PURCHASE)).items.map((i) => i.kind)).toContain('task_moved_away');
    });
  });
});
