import type { ReactNode } from 'react';
import type { ChangeModeView } from '@/views/booking-changes/types';
import type { FormStep } from '@/views/booking-form/types';
import { StaffShell } from '@/views/StaffShell';
import { check, idProof } from './b11-fixtures';
import { sales } from './b11-states';
import { B1r2LiveForm } from './b1r2-live-form';
import { BOOKFORM_ACTIONS, ownerCore, OWNER_TRAVELLERS, revisionView } from './bookform-states';

/*
 * LOCAL DESIGN-REVIEW GALLERY: Batch 1 release 2, the Passengers card while a
 * change or a fix is open. Traveller A has a file of the accepted booking and
 * one attached in this draft; traveller B has a file of the accepted booking.
 * Every name is made up; nothing reaches a database.
 */

const ACCEPTED = [idProof(1), idProof(3)];
const ATTACHED_NOW = idProof(5, { fileName: 'sample-new-id.pdf', mime: 'application/pdf' });
const FILES = [[ACCEPTED[0]!, ATTACHED_NOW], [ACCEPTED[1]!]];

function passengers(kind: 'change' | 'fix'): ReactNode {
  const state = `b1r2-passengers-${kind}`;
  const view = {
    ...revisionView({ changedFields: [] }, [check('no_changes', true)]),
    travellers: OWNER_TRAVELLERS.map((t, i) => ({ ...t, idProofs: FILES[i] ?? [] })),
  };
  const vm = ownerCore(view);
  const changeMode: ChangeModeView = {
    changeRequestId: 'c2000000-0000-4000-8000-000000000001',
    refNo: 'CR-2026-000001',
    kind: 'change',
    changeSummary: 'Synthetic: a different traveller goes on this trip',
    requestItemIds: [vm.items[0]!.itemId],
    changedItemIds: [],
    itemNos: Object.fromEntries(vm.items.map((i) => [i.itemId, i.itemNo])),
    contentHash: 'b'.repeat(64),
    canSubmit: true,
  };
  const steps = Object.fromEntries((['travellers', 'stay', 'finish'] as const).map((k) => [k, `/preview/${state}`])) as Record<FormStep, string>;
  return (
    <StaffShell viewer={sales} currentPath="/app/deals">
      <B1r2LiveForm
        vm={{ ...vm, initialStep: 'travellers' }}
        view={view}
        actions={BOOKFORM_ACTIONS}
        links={{ steps, reload: `/preview/${state}`, deal: '/preview/b11-deal-draft', book: '/preview/b11-submitted-sales' }}
        ownerText="You"
        changeMode={kind === 'change' ? changeMode : null}
        acceptedFileIds={ACCEPTED.map((f) => f.fileId)}
      />
    </StaffShell>
  );
}

const STATES: Record<string, () => ReactNode> = {
  'b1r2-passengers-change': () => passengers('change'),
  'b1r2-passengers-fix': () => passengers('fix'),
};

export function renderB1r2State(state: string): ReactNode | null {
  return STATES[state]?.() ?? null;
}
