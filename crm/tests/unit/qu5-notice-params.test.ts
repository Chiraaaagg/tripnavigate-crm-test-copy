import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { NOTICE_DEPARTMENTS, NOTICE_DETAIL_KINDS, NOTICE_KINDS, NOTICE_PARAM_KEYS, NOTICE_SERVICE_NAME_MAX, type NoticeItemDTO, noticeDetail, noticeText } from '@/modules/notices/contracts';
import { NoticeItemSchema, NoticeParamsSchema } from '@/modules/notices/dto';
import { parseNoticeInbox } from '@/modules/notices/validate';

/**
 * Issues batch 5 (contract 3.4, 4.6 and 6): task notices carry the service
 * name (`serviceName`, 1 to 80 characters, no control character) and the bell
 * and the Notices page show it as a second line (noticeDetail). noticeText is
 * not changed, so push and pop-up bodies stay as they were. An app from
 * before this batch drops the new key instead of refusing the notice (the
 * database is released first).
 */

const ID = '00000000-0000-4000-8000-000000000001';
const raw = (params: Record<string, unknown>, kind = 'task_new') => ({
  noticeId: ID,
  seq: 1,
  kind,
  priority: 'normal',
  escalated: false,
  createdAt: '2026-12-16T06:00:00Z',
  readAt: null,
  doneAt: null,
  resolvedAt: null,
  resolvedReason: null,
  dealId: ID,
  dealReference: 'SYN-JOD-101',
  taskId: ID,
  department: 'purchase',
  params,
  link: { kind: 'task', id: ID },
});
const inbox = (params: Record<string, unknown>) => ({ enabled: true, unreadCount: 1, urgentCount: 0, latestSeq: 1, soundOn: false, items: [raw(params)] });

const BASE = { dealReference: 'SYN-JOD-101', department: 'purchase', serviceType: 'hotel' } as const;
const NAME = 'Example Lake Hotel · Udaipur';

describe('serviceName in the params allowlist', () => {
  it('is an allowed key, limited to 80 characters', () => {
    expect(NOTICE_PARAM_KEYS).toContain('serviceName');
    expect(NOTICE_SERVICE_NAME_MAX).toBe(80);
  });

  it('the zod schema and the hand validator both accept a service name', () => {
    expect(NoticeParamsSchema.parse({ ...BASE, serviceName: NAME }).serviceName).toBe(NAME);
    expect(parseNoticeInbox(inbox({ ...BASE, serviceName: NAME }))?.items[0]?.params.serviceName).toBe(NAME);
  });

  it('80 characters pass; 81 characters and an empty name are refused', () => {
    const eighty = 'x'.repeat(80);
    expect(NoticeParamsSchema.safeParse({ serviceName: eighty }).success).toBe(true);
    expect(parseNoticeInbox(inbox({ serviceName: eighty }))).not.toBeNull();
    for (const bad of ['x'.repeat(81), '']) {
      expect(NoticeParamsSchema.safeParse({ serviceName: bad }).success, bad.length.toString()).toBe(false);
      expect(parseNoticeInbox(inbox({ serviceName: bad })), bad.length.toString()).toBeNull();
    }
  });

  it('counts characters as the database does (an emoji or accented letter is one character)', () => {
    const name = `${'é'.repeat(79)}🏨`;
    expect(NoticeParamsSchema.safeParse({ serviceName: name }).success).toBe(true);
    expect(parseNoticeInbox(inbox({ serviceName: name }))).not.toBeNull();
  });

  it('refuses a control character (line break, tab, NUL, escape)', () => {
    for (const bad of ['Hotel\nUdaipur', 'Hotel\tUdaipur', 'Hotel\u0000', 'Hotel\u001b[31m']) {
      expect(NoticeParamsSchema.safeParse({ serviceName: bad }).success, JSON.stringify(bad)).toBe(false);
      expect(parseNoticeInbox(inbox({ serviceName: bad })), JSON.stringify(bad)).toBeNull();
    }
  });

  it('refuses a value that is not text', () => {
    expect(NoticeParamsSchema.safeParse({ serviceName: 42 }).success).toBe(false);
    expect(parseNoticeInbox(inbox({ serviceName: 42 }))).toBeNull();
  });
});

describe('old parser drops serviceName (release order: database first, app second)', () => {
  // Snapshot of NoticeParamsSchema as released before this batch (main c2d7867a, src/modules/notices/dto.ts).
  const paramText = z.string().min(1).max(60).regex(/^[A-Za-z0-9 _./-]+$/);
  const OldNoticeParamsSchema = z.object({
    dealReference: paramText.optional(),
    department: z.enum(NOTICE_DEPARTMENTS).optional(),
    refNo: paramText.optional(),
    serviceType: paramText.optional(),
    versionNo: z.number().int().positive().optional(),
    status: z.union([paramText, z.number().int().nonnegative().max(999).transform(String)]).optional(),
  });

  it('the old schema accepts the notice and leaves the new key out', () => {
    const parsed = OldNoticeParamsSchema.safeParse({ ...BASE, serviceName: NAME });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(BASE);
    expect(parsed.data).not.toHaveProperty('serviceName');
  });

  it('the old hand validator built its result from the known keys only', () => {
    // The released validate.ts copied dealReference, department, refNo, serviceType, versionNo and status;
    // any other key was never read. Same rule, same answer:
    const OLD_KEYS = ['dealReference', 'department', 'refNo', 'serviceType', 'versionNo', 'status'];
    const kept = Object.fromEntries(Object.entries({ ...BASE, serviceName: NAME }).filter(([k]) => OLD_KEYS.includes(k)));
    expect(kept).toEqual(BASE);
  });

  it('the new item schema keeps a notice without the key exactly as before', () => {
    const item = NoticeItemSchema.parse(raw(BASE));
    expect(item.params).toEqual(BASE);
    expect(noticeDetail(item)).toBeNull();
  });
});

describe('noticeDetail', () => {
  const item = (kind: NoticeItemDTO['kind'], params: NoticeItemDTO['params']) => ({ kind, params });

  it('only the four task kinds get a detail line', () => {
    expect([...NOTICE_DETAIL_KINDS].sort()).toEqual(['supplier_confirmed', 'task_assigned', 'task_completed', 'task_new']);
    for (const kind of NOTICE_KINDS) {
      const detail = noticeDetail(item(kind, { ...BASE, department: 'purchase', serviceName: NAME }));
      if (NOTICE_DETAIL_KINDS.includes(kind)) expect(detail, kind).toBe(`Hotel · ${NAME}`);
      else expect(detail, kind).toBeNull();
    }
  });

  it('names each service type in words', () => {
    const cases: Array<[string, string]> = [
      ['hotel', 'Hotel'],
      ['transfer', 'Transfer'],
      ['activity', 'Activity'],
      ['flight', 'Flight'],
      ['visa', 'Visa'],
      ['passport', 'Passport'],
    ];
    for (const [type, label] of cases) {
      expect(noticeDetail(item('task_new', { serviceType: type, serviceName: 'Example service' })), type).toBe(`${label} · Example service`);
    }
  });

  it('an unknown or missing service type shows the name alone', () => {
    expect(noticeDetail(item('task_assigned', { serviceType: 'boat', serviceName: 'Example cruise' }))).toBe('Example cruise');
    expect(noticeDetail(item('task_assigned', { serviceName: 'Example cruise' }))).toBe('Example cruise');
  });

  it('no name or a blank name shows no line', () => {
    expect(noticeDetail(item('task_new', { serviceType: 'hotel' }))).toBeNull();
    expect(noticeDetail(item('task_new', { serviceType: 'hotel', serviceName: '   ' }))).toBeNull();
  });
});

describe('noticeText is unchanged for every kind', () => {
  const base = { dealReference: 'BX-1001', refNo: 'SP-2026-000001', department: 'purchase' as const, status: 'approved', serviceType: 'hotel', versionNo: 2 };

  it('adding serviceName changes no notice text (push and pop-up bodies stay as they were)', () => {
    // task_moved_away names its service in the text itself (exact words below); every other kind stays as it was.
    for (const kind of NOTICE_KINDS.filter((k) => k !== 'task_moved_away')) {
      const without = noticeText({ kind, params: base, dealReference: 'BX-1001', department: 'purchase' } as never);
      const withName = noticeText({ kind, params: { ...base, serviceName: NAME }, dealReference: 'BX-1001', department: 'purchase' } as never);
      expect(withName, kind).toBe(without);
      expect(withName, kind).not.toContain('Udaipur');
    }
  });

  it('task_moved_away is the one kind whose text names the service', () => {
    const text = (params: Record<string, unknown>) => noticeText({ kind: 'task_moved_away', params, dealReference: 'BX-1001', department: 'purchase' } as never);
    expect(text({ ...base, serviceName: NAME })).toBe(`${NAME} was moved to another person by the Manager.`);
    expect(text(base)).toBe('BX-1001 Purchase work was moved to another person by the Manager.');
  });

  it('known strings from before this batch', () => {
    expect(noticeText({ kind: 'payment_to_record', params: { refNo: 'SP-2026-000001', serviceName: NAME }, dealReference: 'BX-1001', department: null } as never)).toBe(
      'Payment request SP-2026-000001 approved. Pay the supplier, then record it.',
    );
  });
});
