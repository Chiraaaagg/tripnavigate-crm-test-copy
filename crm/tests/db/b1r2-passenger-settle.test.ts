import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { ACC, HOTEL_ITEM, OWNER, REASON, SQLB, VISA_ITEM, rid } from './acc3-relb-support';
import { auditHelpers } from './audit-support';

/**
 * Batch 1 release 2: the accepted passengers when a draft that follows a
 * confirmed version ends. Every case runs in its own rolled-back transaction;
 * synthetic data only.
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
