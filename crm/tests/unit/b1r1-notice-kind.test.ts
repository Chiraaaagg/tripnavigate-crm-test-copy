import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NOTICE_DETAIL_KINDS, NOTICE_KINDS, NOTICE_TONE, noticeText, PUSH_TASK_KINDS } from '@/modules/notices/contracts';

/**
 * Batch 1 release 1: the app can show the notice kind `task_moved_away`, and
 * no migration of the release writes it. Synthetic names only.
 */

const text = (params: Record<string, unknown>, department: string | null = 'purchase') =>
  noticeText({ kind: 'task_moved_away', params, dealReference: 'SYN-JOD-001', department } as never);

describe('task_moved_away', () => {
  it('is the last kind, has the tone of task_assigned, and is in neither the push list nor the detail list', () => {
    expect(NOTICE_KINDS.at(-1)).toBe('task_moved_away');
    expect(NOTICE_TONE.task_moved_away).toBe(NOTICE_TONE.task_assigned);
    expect(PUSH_TASK_KINDS).not.toContain('task_moved_away');
    expect(NOTICE_DETAIL_KINDS).not.toContain('task_moved_away');
  });

  it('names the service', () => {
    expect(text({ dealReference: 'SYN-JOD-001', department: 'purchase', serviceType: 'hotel', serviceName: 'Example Lake Hotel' })).toBe(
      'Example Lake Hotel was moved to another person by the Manager.',
    );
  });

  it('without a service name it names the Deal and the work', () => {
    expect(text({ dealReference: 'SYN-JOD-001', department: 'purchase' })).toBe('SYN-JOD-001 Purchase work was moved to another person by the Manager.');
    expect(text({ dealReference: 'SYN-JOD-001', department: 'purchase', serviceName: '   ' })).toBe('SYN-JOD-001 Purchase work was moved to another person by the Manager.');
    expect(text({ dealReference: 'SYN-JOD-001' }, null)).toBe('SYN-JOD-001 work was moved to another person by the Manager.');
  });

  it('no migration of the release names the kind or writes a notice', () => {
    const folder = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/migrations');
    const files = readdirSync(folder).filter((f) => f.startsWith('20261227') && f.includes('_b1r1_'));
    expect(files).toHaveLength(4);
    for (const file of files) {
      const sql = readFileSync(join(folder, file), 'utf8');
      expect(sql, file).not.toContain('task_moved_away');
      expect(sql, file).not.toContain('notice_write');
    }
  });
});
