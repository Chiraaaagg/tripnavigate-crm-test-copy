import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { acc3Helpers } from './acc3-support';

/**
 * Issues batch 1, QF "Write-offs Off" (plan.md Batch 1), migration
 * 20261216000110_qf_write_offs_off: write_off_enabled goes false where true,
 * through the settings audit path (one settings.accounts_changed row naming the
 * column, the migration as the command and the owner's reason). A company
 * already Off is not touched and gets no audit row.
 *
 * The migration ran on the test database when it was built (no company had
 * write-offs On, so it changed nothing); here its statement is run again from
 * the file inside a rolled-back owner transaction after a Super Admin turned
 * write-offs On. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = acc3Helpers(() => db);
const { owner } = h;

const FILE = join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261216000110_qf_write_offs_off.sql');
const REASON = 'Owner APPROVE 5 December 2026 (declutter step 4): write-offs Off; applied by migration';

/** The migration's one statement (the DO block), as written in the file. */
function migrationStep(): string {
  const text = readFileSync(FILE, 'utf8');
  const from = text.indexOf('do $$');
  const to = text.indexOf('\n$$;\n', from);
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  return text.slice(from, to + 4);
}

type Setting = { legal_entity_id: string; write_off_enabled: boolean; write_off_limit_paise: string; row_version: number };
const settings = () =>
  owner<Setting>('select legal_entity_id, write_off_enabled, write_off_limit_paise::text, row_version from public.accounts_settings order by legal_entity_id');

describe('write-offs Off by migration', () => {
  it('turns write-offs Off where On, keeps the limit, and leaves one settings audit row with the command and reason', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.writeOffOn(true, '300000');
      const before = await settings();
      const on = before.filter((s) => s.write_off_enabled);
      expect(on.length).toBeGreaterThan(0);
      const lastId = await h.lastAuditId();

      await resetActor(db);
      await db.exec(migrationStep());

      const after = await settings();
      expect(after.every((s) => !s.write_off_enabled)).toBe(true);
      for (const s of on) {
        expect(after.find((a) => a.legal_entity_id === s.legal_entity_id), 'limit kept, version + 1')
          .toMatchObject({ write_off_limit_paise: s.write_off_limit_paise, row_version: s.row_version + 1 });
      }
      for (const s of before.filter((x) => !x.write_off_enabled)) {
        expect(after.find((a) => a.legal_entity_id === s.legal_entity_id)!.row_version, 'a company already Off is not touched').toBe(s.row_version);
      }
      const rows = (await h.auditsSince(lastId)).filter((a) => a.action === 'settings.accounts_changed');
      expect(rows).toHaveLength(on.length);
      for (const a of rows) {
        expect(a.reason).toBe(REASON);
        expect(a.details).toMatchObject({ operation: 'update', columns: ['write_off_enabled'], command: 'migration 20261216000110_qf_write_offs_off' });
      }
      // The change command and reason do not leak into the rest of the transaction.
      const [cfg] = await owner<{ c: string | null; r: string | null }>(
        `select nullif(current_setting('tripnavigate.change_command', true), '') as c, nullif(current_setting('tripnavigate.change_reason', true), '') as r`);
      expect(cfg).toEqual({ c: null, r: null });

      // Run again: nothing is On, nothing changes, no audit row.
      const again = await h.lastAuditId();
      await db.exec(migrationStep());
      expect((await h.auditsSince(again)).filter((a) => a.action === 'settings.accounts_changed')).toHaveLength(0);
    });
  });
});
