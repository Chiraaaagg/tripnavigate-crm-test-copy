import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import type { TestDb } from '../helpers/db';

/**
 * Speed work, part E (migrations 20270101000200, 0210, 0220): the function
 * bodies the three Book now readers had before, installed next to the current
 * ones under test-only names ending in `_previous`. Used by the equality suite
 * (tests/db/speed-book-readers.test.ts) and the timing suite
 * (tests/supabase/speed-book-readers.real.test.ts). Call it inside a rolled-back
 * transaction (asOwner), so the copies never stay in a database.
 *
 * A later migration that changes an answer of one of these readers on purpose
 * ends the comparison for that reader: take the reader out of READERS then.
 */
const OLD_BODIES = [
  { file: '20261204000130_supplier_master_reads.sql', name: 'public.booking_form_get' },
  // booking_panel called deal_services_json, so its copy calls the copy of that one.
  { file: '20261119000300_b11_revision.sql', name: 'authz.deal_services_json' },
  { file: '20261119000300_b11_revision.sql', name: 'public.booking_panel' },
  { file: '20261228000500_b1r2_id_files.sql', name: 'public.intake_checklist' },
] as const;

/** The readers the app calls. */
export const READERS = ['public.booking_form_get', 'public.booking_panel', 'public.intake_checklist'] as const;
/** No API role may call this one; it is compared as the database owner with the claims of each person. */
export const SERVICES_READER = 'authz.deal_services_json';

/** The CREATE statement of `name` in a migration file, as written there. */
function definition(file: string, name: string): string {
  const sql = readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), 'utf8');
  const head = `create or replace function ${name}(`;
  const start = sql.indexOf(head);
  expect(start, `${name} is defined in ${file}`).toBeGreaterThan(-1);
  expect(sql.indexOf(head, start + 1), `${name} is defined once in ${file}`).toBe(-1);
  const end = sql.indexOf('\n$$;', start);
  expect(end, `${name} ends in ${file}`).toBeGreaterThan(start);
  return sql.slice(start, end + 4);
}

/** Installs the earlier bodies as `<name>_previous`, with the grants of the real functions. */
export async function installPreviousReaders(db: TestDb): Promise<void> {
  for (const { file, name } of OLD_BODIES) {
    await db.query(
      definition(file, name)
        .replace(`function ${name}(`, `function ${name}_previous(`)
        .replaceAll(`${SERVICES_READER}(p_deal_id)`, `${SERVICES_READER}_previous(p_deal_id)`),
    );
    await db.query(`revoke all on function ${name}_previous(uuid) from public, anon, authenticated, service_role`);
    if (name.startsWith('public.')) await db.query(`grant execute on function ${name}_previous(uuid) to authenticated`);
  }
  const [panel] = await db.query<{ src: string }>(`select prosrc as src from pg_proc where oid = 'public.booking_panel_previous(uuid)'::regprocedure`);
  expect(panel!.src, 'the earlier panel reads the earlier services').toContain(`${SERVICES_READER}_previous(`);
  expect(panel!.src).not.toContain(`${SERVICES_READER}(`);
}
