import type { ReactNode } from 'react';
import { Card, CardBody } from '@/components/ui/card';
import { PageHeader } from '@/components/ui/page-header';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import type { GoogleReviewDTO } from '@/modules/deal-reviews/contracts';
import { GoogleReviewLine } from '@/views/deal-workspace/google-review';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import * as RA from './qu5-review-preview-actions';

/*
 * Issues batch 5 (QU5) preview states: the "Google review" row of the Deal
 * Overview in its three states, the mark dialog (empty and refused with the
 * typed values kept) and the undo confirmation. The row sits in the
 * Overview's own SummaryList beside a Team and a Bitrix row, so spacing and
 * wrapping match the real tab. Synthetic props only (example link on an
 * example.com address, invented names); rendered by the design-review gallery
 * (tests/e2e/qu5-google-review.e2e.ts), never in production.
 */

const salesViewer: ShellViewer = {
  displayName: 'Synthetic Sales Delhi A',
  primaryRole: 'Sales',
  primaryBranch: 'Delhi',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeeLeads: true,
};

const DEAL_ID = 'd5102000-0000-4000-8000-000000000022';
const NOT_RECEIVED: GoogleReviewDTO = { dealId: DEAL_ID, status: 'not_received', receivedOn: null, reviewUrl: null, markedByName: null, markedAt: null, canMark: true, rowVersion: 0 };
const RECEIVED: GoogleReviewDTO = {
  dealId: DEAL_ID,
  status: 'received',
  receivedOn: '2026-12-12',
  reviewUrl: 'https://example.com/synthetic-review/22',
  markedByName: 'Synthetic Sales Delhi A',
  markedAt: '2026-12-12T09:30:00Z',
  canMark: true,
  rowVersion: 1,
};

function overview(line: ReactNode) {
  return (
    <StaffShell viewer={salesViewer} currentPath="/app/deals">
      <PageHeader title="Synthetic family holiday, Goa" description="BX-905122 · Overview" />
      <Card>
        <CardBody>
          <SummaryList>
            <SummaryRow label="Team">Sales: You</SummaryRow>
            <SummaryRow label="Google review">{line}</SummaryRow>
            <SummaryRow label="Bitrix">Deal #905122 · Won</SummaryRow>
          </SummaryList>
        </CardBody>
      </Card>
    </StaffShell>
  );
}

const STATES: Record<string, () => ReactNode> = {
  'qu5-google-review-not-received': () => overview(<GoogleReviewLine review={NOT_RECEIVED} markAction={RA.qu5ReviewMarkAction} undoAction={RA.qu5ReviewUndoAction} />),
  'qu5-google-review-read-only': () => overview(<GoogleReviewLine review={{ ...NOT_RECEIVED, canMark: false }} />),
  'qu5-google-review-received': () => overview(<GoogleReviewLine review={RECEIVED} markAction={RA.qu5ReviewMarkAction} undoAction={RA.qu5ReviewUndoAction} />),
  'qu5-google-review-received-no-link': () => overview(<GoogleReviewLine review={{ ...RECEIVED, reviewUrl: null, canMark: false }} />),
  'qu5-google-review-dialog': () =>
    overview(<GoogleReviewLine review={NOT_RECEIVED} markAction={RA.qu5ReviewMarkAction} undoAction={RA.qu5ReviewUndoAction} initialDialog="mark" />),
  // Someone else marked it first: the refusal shows and the typed values stay.
  'qu5-google-review-dialog-taken': () =>
    overview(<GoogleReviewLine review={NOT_RECEIVED} markAction={RA.qu5ReviewMarkTakenAction} undoAction={RA.qu5ReviewUndoAction} initialDialog="mark" />),
  'qu5-google-review-undo': () =>
    overview(<GoogleReviewLine review={RECEIVED} markAction={RA.qu5ReviewMarkAction} undoAction={RA.qu5ReviewUndoAction} initialDialog="undo" />),
  'qu5-google-review-undo-changed': () =>
    overview(<GoogleReviewLine review={RECEIVED} markAction={RA.qu5ReviewMarkAction} undoAction={RA.qu5ReviewUndoChangedAction} initialDialog="undo" />),
};

export const QU5_REVIEW_STATES = Object.keys(STATES);

export function renderQu5ReviewState(state: string): ReactNode | null {
  const render = STATES[state];
  return render ? render() : null;
}
