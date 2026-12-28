import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { RpcClient } from '@/modules/fulfilment/commands';
import { NOTICE_KINDS } from '@/modules/notices/contracts';
import { taskMoveFinished, taskReassign } from '@/modules/procurement/commands';

/**
 * Batch 1 release 2, package N: the database and the app name the same notice
 * kinds in the same order, and both Purchase move forms call the command with
 * a reason argument (null for work in progress). Synthetic ids only.
 */

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/migrations');

/** The kinds in the last definition of authz.notice_kinds, in file order. */
function databaseKinds(): { file: string; kinds: string[] } {
  const found = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .flatMap((file) =>
      [...readFileSync(join(MIGRATIONS, file), 'utf8').matchAll(/create (?:or replace )?function authz\.notice_kinds\(\)[\s\S]*?\$\$([\s\S]*?)\$\$/g)]
        .map((m) => ({ file, body: m[1]! })),
    );
  const last = found.at(-1)!;
  const code = last.body.replace(/--.*$/gm, '');
  return { file: last.file, kinds: [...code.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!) };
}

describe('notice kinds', () => {
  it('the last database list equals the list of the app, in the same order', () => {
    const { file, kinds } = databaseKinds();
    expect(kinds, file).toEqual([...NOTICE_KINDS]);
    expect(kinds.at(-1)).toBe('task_moved_away');
    expect(new Set(kinds).size).toBe(kinds.length);
  });
});

describe('the Purchase move commands', () => {
  const TASK = '11111111-1111-4111-8111-111111111111';
  const FROM = '22222222-2222-4222-8222-222222222222';
  const TO = '33333333-3333-4333-8333-333333333333';
  function client(data: unknown): RpcClient & { calls: Array<[string, unknown]> } {
    const calls: Array<[string, unknown]> = [];
    return {
      calls,
      rpc(fn, args) {
        calls.push([fn, args]);
        return Promise.resolve({ data, error: null });
      },
    };
  }

  it('work in progress moves with four arguments and no reason', async () => {
    const c = client({ taskId: TASK, outcome: 'created' });
    expect(await taskReassign(c, TASK, FROM, TO)).toEqual({ taskId: TASK, outcome: 'created' });
    expect(c.calls).toEqual([['purchase_task_reassign', { p_task_id: TASK, p_expected_assignee: FROM, p_to_user_id: TO, p_reason: null }]]);
  });

  it('booked work moves with the reason given', async () => {
    const c = client({ taskId: TASK, outcome: 'existing' });
    expect(await taskMoveFinished(c, TASK, FROM, TO, 'Synthetic reason for a move')).toEqual({ taskId: TASK, outcome: 'existing' });
    expect(c.calls).toEqual([
      ['purchase_task_reassign', { p_task_id: TASK, p_expected_assignee: FROM, p_to_user_id: TO, p_reason: 'Synthetic reason for a move' }],
    ]);
  });
});
