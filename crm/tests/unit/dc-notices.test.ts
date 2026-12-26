import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NOTICE_TONE, type NoticeItemDTO, noticeText } from '@/modules/notices/contracts';
import { groupNotices } from '@/modules/notices/group';
import { noticeHref } from '@/modules/notices/href';
import { decidePopup } from '@/modules/notices/popup-policy';

/*
 * Declutter DC6 (brief dc6-brief.md, 3 December 2026): the bell after the
 * declutter. The new "package approved" notice reads plainly, the review
 * notices name the package, and an old notice of a closed area keeps its
 * text but never opens a closed page: no "Open" in the bell, no address in a
 * pop-up or push. Nothing is deleted or filtered by kind. Synthetic values.
 */

let n = 0;
const item = (over: Partial<NoticeItemDTO> = {}): NoticeItemDTO => {
  n += 1;
  return {
    noticeId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    seq: n,
    kind: 'task_new',
    priority: 'normal',
    escalated: false,
    createdAt: new Date(Date.UTC(2026, 11, 3, 6, 0, 0) + n * 60_000).toISOString(),
    readAt: null,
    doneAt: null,
    resolvedAt: null,
    resolvedReason: null,
    dealId: 'd0000000-0000-4000-8000-000000000001',
    dealReference: 'SYN-JOD-201',
    taskId: null,
    department: 'purchase',
    params: { dealReference: 'SYN-JOD-201' },
    link: null,
    ...over,
  } as NoticeItemDTO;
};
const ID = 'a0000000-0000-4000-8000-000000000414';

describe('notice words', () => {
  it('package approved: the number of hotels, plain, no amount; normal and silent', () => {
    const text = (status?: string) => noticeText(item({ kind: 'package_approved', params: { dealReference: 'SYN-JOD-201', ...(status ? { status } : {}) } }));
    expect(text('1')).toBe('Package approved. You may book the hotel.');
    expect(text('3')).toBe('Package approved. You may book all 3 hotels.');
    expect(text()).toBe('Package approved. You may book its hotels.');
    expect(text('abc')).toBe('Package approved. You may book its hotels.');
    expect(NOTICE_TONE.package_approved).toBe('none');
  });

  it('Accounts returns or approves the package once; the words name the package', () => {
    expect(noticeText(item({ kind: 'review_returned', priority: 'urgent', dealReference: 'SYN-JOD-215', params: { dealReference: 'SYN-JOD-215' } }))).toBe('Accounts returned package SYN-JOD-215');
    expect(noticeText(item({ kind: 'review_approved', dealReference: 'SYN-JOD-213', params: { dealReference: 'SYN-JOD-213' } }))).toBe('Accounts approved package SYN-JOD-213');
    expect(NOTICE_TONE.review_returned).toBe('urgent');
    expect(NOTICE_TONE.review_approved).toBe('none');
  });
});

describe('closed areas: text stays, no link', () => {
  // Issues batch 3 (contract 7.4): supplier_payment is open again (tests/unit/pa-hidden-areas.test.ts).
  const closed = [
    { kind: 'go_ahead', notice: 'go_ahead_decided' },
    { kind: 'funding', notice: 'task_new' },
    { kind: 'small_balances', notice: 'task_new' },
    { kind: 'workspace_row', notice: 'task_new' },
    { kind: 'supplier_refund', notice: 'task_new' },
    { kind: 'rate_contract', notice: 'task_new' },
  ] as const;

  it.each(closed)('link kind $kind resolves to no address', ({ kind, notice: noticeKind }) => {
    const notice = item({ kind: noticeKind as NoticeItemDTO['kind'], params: { dealReference: 'SYN-JOD-201', refNo: 'SP-2026-000043' }, link: { kind, id: ID } as NoticeItemDTO['link'] });
    expect(noticeHref(notice)).toBeNull();
    expect(noticeText(notice).length).toBeGreaterThan(5);
  });

  it('the refund payout queue is closed; a refund to approve still opens Approvals', () => {
    expect(noticeHref(item({ kind: 'refund_payout_due', link: { kind: 'refund', id: ID } }))).toBeNull();
    expect(noticeHref(item({ kind: 'refund_to_approve', link: { kind: 'refund', id: ID } }))).toBe('/app/approvals?tab=refunds');
  });

  it('open areas keep their link: task, Deal, Approvals, Customer messages timer', () => {
    expect(noticeHref(item({ kind: 'package_approved', department: 'purchase', link: { kind: 'task', id: ID } }))).toBe(`/app/purchase/${ID}`);
    expect(noticeHref(item({ kind: 'review_returned', link: { kind: 'deal', id: ID } }))).toBe(`/app/deals/${ID}`);
    expect(noticeHref(item({ kind: 'task_new', link: { kind: 'approvals', id: ID } }))).toBe('/app/approvals');
    expect(noticeHref(item({ kind: 'task_new', link: { kind: 'timer', id: ID } }))).toBe('/app/admin/customer-messages?tab=setup');
    // Issues batch 6 (contract section 9): Customer documents is open again as Accounts › Bills.
    expect(noticeHref(item({ kind: 'task_new', link: { kind: 'customer_document', id: ID } }))).toBe('/app/accounts/documents?dealReference=SYN-JOD-201');
  });

  it('bill notices show no link while Bills is closed for the viewer (customer documents Off), and open once it is open', () => {
    const doc = item({ kind: 'task_new', link: { kind: 'customer_document', id: ID } });
    const held = item({ kind: 'bill_held', link: { kind: 'deal_documents', id: ID } });
    for (const n of [doc, held]) {
      expect(noticeHref(n, { billsOpen: false })).toBeNull();
      expect(noticeText(n).length).toBeGreaterThan(5);
    }
    expect(noticeHref(doc, { billsOpen: true })).toBe('/app/accounts/documents?dealReference=SYN-JOD-201');
    expect(noticeHref(held, { billsOpen: true })).toBe(`/app/deals/${ID}?tab=documents`);
    // Other links never depend on it.
    expect(noticeHref(item({ kind: 'review_returned', link: { kind: 'deal', id: ID } }), { billsOpen: false })).toBe(`/app/deals/${ID}`);
    const urgent = item({ kind: 'bill_held', priority: 'urgent', link: { kind: 'deal_documents', id: ID } });
    const popup = decidePopup({ popupsOn: true, permission: 'granted', supported: true, isLeader: true, tabVisibleAndFocused: false, items: [urgent], lastPoppedSeq: 0, billsOpen: false });
    if (popup.show) expect(popup.popups.every((p) => p.href === null)).toBe(true);
  });

  it('a pop-up of a closed-area notice carries its text and no address', () => {
    const open = item({ kind: 'review_returned', priority: 'urgent', link: { kind: 'deal', id: ID } });
    const shut = item({ kind: 'review_returned', priority: 'urgent', link: { kind: 'go_ahead', id: ID } });
    const decision = decidePopup({ popupsOn: true, permission: 'granted', supported: true, isLeader: true, tabVisibleAndFocused: false, items: [open, shut], lastPoppedSeq: 0 });
    expect(decision.show).toBe(true);
    if (!decision.show) return;
    const byTag = new Map(decision.popups.map((p) => [p.tag.slice(-12), p]));
    expect(byTag.get(open.noticeId.slice(-12))?.href).toBe(`/app/deals/${ID}`);
    expect(byTag.get(shut.noticeId.slice(-12))).toMatchObject({ body: noticeText(shut), href: null });
  });

  it('closed-area notices are kept in the bell list (nothing deleted or filtered)', () => {
    const items = [
      item({ kind: 'payment_to_record', params: { refNo: 'SP-2026-000043' }, link: { kind: 'supplier_payment', id: ID } }),
      item({ kind: 'go_ahead_decided', dealId: 'd0000000-0000-4000-8000-000000000002', link: { kind: 'go_ahead', id: ID } }),
      item({ kind: 'package_approved', dealId: 'd0000000-0000-4000-8000-000000000003', params: { status: '3' }, link: { kind: 'task', id: ID } }),
    ];
    const g = groupNotices(items);
    const listed = [...g.urgent, ...g.entries.flatMap((e) => (e.type === 'single' ? [e.item] : e.items))];
    expect(listed.map((i) => i.noticeId).sort()).toEqual(items.map((i) => i.noticeId).sort());
  });
});

describe('one rule for every channel', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const read = (file: string) => readFileSync(join(root, file), 'utf8');

  it('the bell, pop-ups and push all take the address from noticeHref', () => {
    // QU5 (contract batch 5, 4.6): the bell's rows moved to rows.tsx, shared with the Notices page.
    expect(read('src/views/notices/rows.tsx')).toMatch(/from '@\/modules\/notices\/href'/);
    expect(read('src/views/notices/bell.tsx')).toMatch(/from '\.\/rows'/);
    expect(read('src/modules/notices/popup-policy.ts')).toMatch(/noticeHref\(/);
    expect(read('src/modules/notices/server/push-dispatch.ts')).toMatch(/noticeHref\(/);
  });

  it('the bell views have no per-kind filter or list of kinds', () => {
    const dir = join(root, 'src/views/notices');
    for (const file of readdirSync(dir)) {
      const text = readFileSync(join(dir, file), 'utf8');
      expect(text, file).not.toMatch(/\bNOTICE_KINDS\b/);
      expect(text, file).not.toMatch(/\.kind\s*[!=]==/);
    }
  });
});
