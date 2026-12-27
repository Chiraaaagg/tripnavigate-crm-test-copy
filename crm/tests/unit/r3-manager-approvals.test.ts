import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { KeptApprovalsCounts, ManagerCostAboveBudgetRow } from '@/modules/approvals/contracts';
import { dayText } from '@/views/accounts-desk/labels';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { ChangeRequestsApprovals } from '@/views/booking-changes/approvals';
import { ChangeReviewPanel, valueText } from '@/views/booking-changes/review';
import * as CF from '@/app/preview/[state]/acc3-changes-fixtures';
import type { ChangeReviewView } from '@/views/booking-changes/types';
import { ManagerApprovalsPage, nothingWaitingText, planApprovalGroups } from '@/views/purchase/manager-approvals';

/*
 * Manager · Approvals (redesign R3, narrowed by declutter DC5): only groups
 * with something waiting are shown, the empty ones are named in one closing
 * line, and every row has one decision (Approve, then "Return with reason"
 * opening the reason box) plus Details. Who may decide stays with the
 * database: the screen only follows canApprove / canDecide / can per row.
 * Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const noop = (async () => ({ ok: true, message: 'ok' })) as unknown as DecisionAction;
const actions = { approveCost: noop, decideFares: noop, decideCancellation: noop, decideChange: noop };
const NONE: KeptApprovalsCounts = { costs: 0, fares: 0, cancellations: 0, changes: 0, total: 0 };
type Props = Parameters<typeof ManagerApprovalsPage>[0];
const render = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(ManagerApprovalsPage, { counts: NONE, costs: [], fares: [], cancellations: [], changes: [], actions, ...over }));

const cost = (over: Partial<ManagerCostAboveBudgetRow> = {}): ManagerCostAboveBudgetRow => ({
  taskId: uuid(1),
  dealReference: 'SYN-R3-001',
  serviceTitle: 'Synthetic Lake Hotel, Udaipur',
  supplierName: 'Synthetic Lake Partners',
  versionNo: 2,
  amountPaise: '3840000',
  budgetPaise: '3600000',
  proposedAt: '2026-11-12T10:00:00+05:30',
  proposedByName: 'Synthetic Purchase',
  canApprove: true,
  contractState: 'none',
  contractTotalPaise: null,
  contractDeviationReason: null,
  ...over,
});

describe('planApprovalGroups', () => {
  it('keeps the page order, shows only groups with rows, a count or a failed read, and names the empty ones', () => {
    const plan = planApprovalGroups([
      { key: 'changes', count: 0, rows: [], failed: true },
      { key: 'cancellations', count: 0, rows: [] },
      { key: 'costs', count: 2, rows: [] },
    ]);
    expect(plan.shown.map((g) => g.key)).toEqual(['costs', 'changes']);
    expect(plan.empty).toEqual(['cancellations']);
  });

  it('says which groups hold nothing in one line, and nothing when every group has work', () => {
    expect(nothingWaitingText(['cancellations', 'changes'])).toBe('Nothing waiting: cancellation charges, changes after confirmation.');
    expect(nothingWaitingText([])).toBeNull();
  });
});

describe('Manager · Approvals page', () => {
  it('shows only the groups with work, the total, and names the empty ones once at the end', () => {
    const html = render({ counts: { ...NONE, costs: 1, total: 1 }, costs: [cost()] });
    expect(html).toContain('Waiting for you');
    expect(html).toContain('data-testid="approvals-total"');
    expect(html).toContain('aria-label="1 waiting"');
    expect(html).toContain('id="ap-costs"');
    expect(html).not.toContain('id="ap-cancel"');
    expect(html).not.toContain('id="ap-changes"');
    expect(html).toContain('Nothing waiting: cancellation charges, changes after confirmation.');
    expect(html).toContain('data-tour="approvals-sections"');
  });

  it('a group the route could not read is shown with a warning, never as 0 waiting rows', () => {
    const html = render({ cancellations: 'error', changes: 'error' });
    expect(html).toContain('Trip cancellation charges could not be loaded');
    expect(html).toContain('Changes after confirmation could not be loaded');
    expect(html).toContain('Nothing was changed. Reload the page.');
    expect(html).not.toContain('Nothing to approve');
  });

  it('shows the empty state when nothing waits anywhere', () => {
    const html = render();
    expect(html).toContain('Nothing to approve');
    expect(html).toContain('Costs above budget, cancellation charges and changes after confirmation appear here.');
    expect(html).not.toContain('data-testid="approvals-total"');
  });

  it('shows no summary chips and no other kinds', () => {
    const html = render({ counts: { ...NONE, costs: 1, total: 1 }, costs: [cost()] });
    expect(html).not.toContain('Waiting for you, by kind');
    expect(html).not.toMatch(/supplier payments|company funding|bank details|suppliers to verify|write-offs|rate contracts to approve|refunds to approve/i);
  });

  it('own request: the actions are shown disabled with the reason (the database refuses it anyway)', () => {
    const html = render({ costs: [cost({ canApprove: false })] });
    expect(html).toContain('You can’t approve your own price. Another Manager decides.');
    // Issues batch 5 (QU5): the page now has a search form above the list, so look for Approve inside any one form.
    expect(html).not.toMatch(/<form[^>]*>(?:(?!<\/form>)[^])*?Approve/);
    // Review P3-6: shown disabled but still focusable (aria-disabled, in no form), so keyboard users reach the reason.
    expect(html).toContain('aria-disabled="true"');
  });

  it('cost above budget approves exactly the version shown (taskId and versionNo posted, no decision field)', () => {
    const html = render({ counts: { ...NONE, costs: 1, total: 1 }, costs: [cost({ versionNo: 7 })] });
    expect(html).toContain(`name="taskId" value="${uuid(1)}"`);
    expect(html).toContain('name="versionNo" value="7"');
    expect(html).not.toContain('name="decision"');
    expect(html).toMatch(/Approve<span class="sr-only"> Synthetic Lake Hotel, Udaipur, rate version 7<\/span>/);
    // There is no return command for a cost above budget.
    expect(html).not.toContain('Return with reason');
    expect(html).toContain('₹2,400.00 above budget');
  });

  it('every row has Details with the record in its name', () => {
    const html = render({ counts: { ...NONE, costs: 1, total: 1 }, costs: [cost()] });
    expect(html).toMatch(/Details<span class="sr-only"> of Synthetic Lake Hotel, Udaipur, rate version 2<\/span>/);
  });
});

describe('Change review: changed first, unchanged folded, usual dates', () => {
  const side = (versionNo: number, nights: string, plan = [{ seq: 1, label: 'Deposit', amountPaise: '100000', dueDate: '2026-12-01' }]) => ({
    versionNo,
    tripStart: '2026-12-12',
    tripEnd: '2026-12-15',
    sellingTotalPaise: '500000',
    plan,
    services: [
      { itemId: 'a', itemNo: 1, serviceType: 'hotel', serviceTitle: 'Synthetic Hotel A', budgetPaise: null, facts: [{ key: 'checkIn', label: 'Check-in', value: nights }] },
      { itemId: 'b', itemNo: 2, serviceType: 'hotel', serviceTitle: 'Synthetic Hotel B', budgetPaise: null, facts: [{ key: 'rooms', label: 'Rooms', value: '1' }] },
    ],
  });
  const review: ChangeReviewView = {
    changeRequestId: 'cr',
    refNo: 'CR-2026-000901',
    kind: 'change',
    status: 'requested',
    rowVersion: 1,
    removalRoute: null,
    customerChargePaise: null,
    base: side(1, '2026-12-12'),
    proposed: side(2, '2026-12-13'),
    changedItemIds: ['a'],
    changedFields: [],
    sentVersionCurrent: true,
    canDecide: true,
  };

  it('writes plain days the usual way and leaves other text alone', () => {
    expect(valueText('2026-12-13')).toBe(dayText('2026-12-13'));
    expect(valueText('From 2026-12-13, 2 rooms')).toBe(`From ${dayText('2026-12-13')}, 2 rooms`);
    expect(valueText(null)).toBe('—');
  });

  it('shows the changed service first and folds the trip facts, plan and services that stay the same', () => {
    const html = renderToStaticMarkup(createElement(ChangeReviewPanel, { review }));
    expect(html).not.toContain('2026-12-13');
    const fold = html.indexOf('Show unchanged details');
    expect(fold).toBeGreaterThan(-1);
    expect(html.indexOf('Synthetic Hotel A')).toBeLessThan(fold);
    expect(html.indexOf('Synthetic Hotel B')).toBeGreaterThan(fold);
    expect(html.indexOf('Trip dates')).toBeGreaterThan(fold);
    expect(html).toContain('<details');
  });
});

describe('confirm steps kept from before the redesign', () => {
  it('a change request still confirms before Approve posts: no approve form outside the dialog', () => {
    const html = renderToStaticMarkup(
      createElement(ChangeRequestsApprovals, { viewer: 'manager', page: { items: [CF.ROW_CHANGE], nextAfter: null, hasMore: false }, reviews: { [CF.ROW_CHANGE.id]: CF.REVIEW_CHANGE }, actions: { decide: noop } }),
    );
    expect(html).toContain('Approve this version');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('name="decision" value="approve"');
    expect(html).toContain('data-slot="decision-footer"');
  });

  it('the same change on the Approvals page also confirms first', () => {
    const html = render({
      counts: { ...NONE, changes: 1, total: 1 },
      changes: [CF.ROW_CHANGE],
      changeReviews: { [CF.ROW_CHANGE.id]: CF.REVIEW_CHANGE },
    });
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('name="decision" value="approve"');
  });

  it('trip cancellation charges stay one press (they had no confirm before)', () => {
    const html = render({
      counts: { ...NONE, cancellations: 1, total: 1 },
      cancellations: [
        {
          cancellationId: uuid(81),
          dealId: uuid(13),
          dealReference: 'SYN-R3-012',
          branchName: 'Jodhpur',
          status: 'sent_to_manager',
          reason: 'Synthetic: the customer cancelled.',
          openedAt: '2026-10-31T06:00:00Z',
          openedByName: 'Synthetic Manager',
          sentAt: '2026-11-01T10:00:00Z',
          sentByName: 'Synthetic Purchase',
          decidedAt: null,
          decidedByName: null,
          returnReason: null,
          rowVersion: 3,
          charges: [],
          totalKeepsPaise: '0',
          totalRefundPaise: '0',
          canDecide: true,
        },
      ],
    });
    expect(html).toContain('name="decision" value="approve"');
    expect(html).toContain(`name="cancellationId" value="${uuid(81)}"`);
    expect(html).toContain('name="rowVersion" value="3"');
  });
});
