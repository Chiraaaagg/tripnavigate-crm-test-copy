#!/usr/bin/env node
// Seeds SYNTHETIC fixture users and data into a LOCAL Supabase stack only.
//
// Usage (after `supabase start` and `supabase db reset`):
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SECRET_KEY=<local secret from `supabase status`> \
//   LOCAL_FIXTURE_PASSWORD=<choose one, 12+ chars> node scripts/seed-local.mjs
//
// Refuses to run against anything that is not localhost, and refuses outright
// when APP_ENV=production. Never use real people. This script and the test
// harness are the ONLY consumers of supabase/fixtures (tests/unit/scope-exclusions.test.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { seedEnvironmentRefusal, seedTargetRefusal } from './lib/seed-guard.mjs';

const url = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321';
const secret = process.env.SUPABASE_SECRET_KEY;
const password = process.env.LOCAL_FIXTURE_PASSWORD;
const databaseUrl = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

function fail(message) {
  console.error(`seed-local: ${message}`);
  process.exit(1);
}

if (process.env.APP_ENV === 'production') {
  fail('refusing to seed: APP_ENV=production. Synthetic fixtures never touch production.');
}

const targetRefusal = seedTargetRefusal(url, databaseUrl);
if (targetRefusal) fail(targetRefusal);
if (!secret) fail('SUPABASE_SECRET_KEY is required (see `supabase status`).');
if (!password || password.length < 12) fail('LOCAL_FIXTURE_PASSWORD (12+ characters) is required.');

const users = {
  'a0000000-0000-4000-8000-000000000001': 'sales.delhi.a@example.test',
  'a0000000-0000-4000-8000-000000000002': 'sales.delhi.b@example.test',
  'a0000000-0000-4000-8000-000000000003': 'purchase.jodhpur@example.test',
  'a0000000-0000-4000-8000-000000000004': 'sales.ahmedabad@example.test',
  'a0000000-0000-4000-8000-000000000005': 'manager.delhi@example.test',
  'a0000000-0000-4000-8000-000000000006': 'accounts.jodhpur@example.test',
  'a0000000-0000-4000-8000-000000000007': 'admin.jodhpur@example.test',
  'a0000000-0000-4000-8000-000000000008': 'former.staff@example.test',
  'a0000000-0000-4000-8000-000000000009': 'moved.staff@example.test',
  'a0000000-0000-4000-8000-000000000010': 'sales.entityb@example.test',
  'a0000000-0000-4000-8000-000000000011': 'visa.jodhpur@example.test',
  'a0000000-0000-4000-8000-000000000012': 'invited.staff@example.test',
  'a0000000-0000-4000-8000-000000000013': 'manager.ahmedabad@example.test',
  // Accounts phase 2 people (supabase/fixtures/accounts_phase2_people.sql; memberships start inactive).
  'a0000000-0000-4000-8000-000000000014': 'accounts.jodhpur.2@example.test',
  'a0000000-0000-4000-8000-000000000015': 'accounts.jodhpur.3@example.test',
  'a0000000-0000-4000-8000-000000000016': 'manager.jodhpur@example.test',
  'a0000000-0000-4000-8000-000000000017': 'manager.jodhpur.2@example.test',
  'a0000000-0000-4000-8000-000000000018': 'manager.flight.delhi@example.test',
  'a0000000-0000-4000-8000-000000000019': 'flight.jodhpur@example.test',
  'a0000000-0000-4000-8000-000000000020': 'visa.jodhpur.2@example.test',
  // Accounts phase 3 people (supabase/fixtures/accounts_phase3_people.sql; memberships start inactive).
  'a0000000-0000-4000-8000-000000000021': 'manager.delhi.2@example.test',
  'a0000000-0000-4000-8000-000000000022': 'manager.ahmedabad.2@example.test',
};

// Never seed a database labelled operational (Phase 6 contract 2.5) or one
// holding real data (local-bitrix-setup labels it 'staging'): synthetic
// fixtures would relabel it 'test'. Checked before any Auth user or row is created.
{
  const guard = new pg.Client({ connectionString: databaseUrl });
  await guard.connect();
  try {
    const env = await guard
      .query('select s.environment from public.deployment_settings s where s.id')
      .catch((error) => (error.code === '42P01' ? { rows: [] } : Promise.reject(error)));
    const refusal = seedEnvironmentRefusal(env.rows.map((r) => r.environment));
    if (refusal) fail(refusal);
  } finally {
    await guard.end();
  }
}

const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });

for (const [id, email] of Object.entries(users)) {
  const { error } = await admin.auth.admin.createUser({ id, email, password, email_confirm: true });
  if (error && !/already/i.test(error.message)) fail(`could not create ${email}: ${error.message}`);
}

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();
try {
  const { rows } = await client.query(`select 1 from public.legal_entities where code = 'SYNTHETIC_B'`);
  if (rows.length === 0) {
    // synthetic_fixtures.sql first (it creates the base rows), then any other
    // fixture files in name order.
    const dir = join(import.meta.dirname, '..', 'supabase', 'fixtures');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => (a === 'synthetic_fixtures.sql' ? -1 : b === 'synthetic_fixtures.sql' ? 1 : a.localeCompare(b)));
    await client.query('begin');
    for (const file of files) await client.query(readFileSync(join(dir, file), 'utf8'));
    await client.query('commit');
    console.log(`seed-local: synthetic fixtures loaded (${files.join(', ')}).`);
  } else {
    // Fixture files whose first line is "-- seed-local: rerun-safe" only add
    // missing rows, so they also load into a stack seeded before they existed.
    const dir = join(import.meta.dirname, '..', 'supabase', 'fixtures');
    const rerun = readdirSync(dir)
      .filter((f) => f.endsWith('.sql') && readFileSync(join(dir, f), 'utf8').startsWith('-- seed-local: rerun-safe'))
      .sort();
    await client.query('begin');
    for (const file of rerun) await client.query(readFileSync(join(dir, file), 'utf8'));
    await client.query('commit');
    console.log(`seed-local: fixtures already present; skipped${rerun.length ? ` except rerun-safe ${rerun.join(', ')}` : ''}.`);
  }
} catch (error) {
  await client.query('rollback').catch(() => {});
  fail(error.message);
} finally {
  await client.end();
}

// Declutter change-over (build contract section 9): the CI seed turns the three
// switches On through the audited setter, as the synthetic Super Admin
// (signed-in claims with two-step sign-in, as asUser in
// tests/e2e/acc-real-support.ts). Each change leaves one
// settings.workflow_changed audit row. Switches already On are left alone, so a
// second run changes nothing. Database tests start from a reset database
// (switches Off) and turn them on with tests/db/dc-switches-on.ts.
const DC_SWITCHES = ['package_single_approval', 'payments_tracking', 'receipt_one_person'];
const SEED_SUPER_ADMIN = 'a0000000-0000-4000-8000-000000000007';
// SEED_DC_SWITCHES=off leaves the switches as the migrations made them (Off): the database and real-stack
// suites that run right after this seed expect that, and turn them on themselves where they test the On path.
if (process.env.SEED_DC_SWITCHES === 'off') {
  console.log('seed-local: declutter switches left as they are (SEED_DC_SWITCHES=off).');
} else {
  const switches = new pg.Client({ connectionString: databaseUrl });
  await switches.connect();
  try {
    const { rows } = await switches.query(
      'select s.package_single_approval, s.payments_tracking, s.receipt_one_person from public.workflow_settings s where s.id',
    );
    if (rows.length !== 1) throw new Error('the workflow settings row is missing; run the migrations first');
    const off = DC_SWITCHES.filter((key) => rows[0][key] !== true);
    for (const key of off) {
      await switches.query('begin');
      try {
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          sub: SEED_SUPER_ADMIN, role: 'authenticated', aal: 'aal2', aud: 'authenticated', iat: now, exp: now + 900,
          amr: [{ method: 'password', timestamp: now - 30 }, { method: 'totp', timestamp: now - 30 }],
        };
        await switches.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
        await switches.query('set local role authenticated');
        await switches.query('select public.admin_set_workflow_setting($1, true, $2)', [key, 'CI seed: declutter change-over']);
        await switches.query('commit');
      } catch (error) {
        await switches.query('rollback').catch(() => {});
        throw error;
      }
    }
    console.log(off.length ? `seed-local: declutter switches turned On (${off.join(', ')}).` : 'seed-local: declutter switches already On.');
  } catch (error) {
    await switches.end().catch(() => {});
    fail(`could not turn the declutter switches On: ${error.message}`);
  }
  await switches.end();
}

// Deactivated fixture staff are also blocked at the Auth layer, as in production.
const ban = await admin.auth.admin.updateUserById('a0000000-0000-4000-8000-000000000008', { ban_duration: '876000h' });
if (ban.error) fail(`could not ban former staff fixture: ${ban.error.message}`);
console.log(`seed-local: ${Object.keys(users).length} synthetic users ready (password from LOCAL_FIXTURE_PASSWORD).`);
