import type { ReactNode } from 'react';
import { PURGE_PATH } from '@/modules/maintenance/purge';
import { PurgeQuotationsNoAccessView, PurgeQuotationsView } from '@/views/maintenance/purge-quotations';
import { previewPurgeDoneAction, previewPurgeRefusedAction } from './dc-purge-preview-actions';
import { PURGE_DRY_REPLY, PURGE_EMPTY_REPLY } from './dc-purge-fixtures';
import { inSettings, settingsOwner, settingsStaffOnly } from './settings-preview-frame';

/*
 * Declutter release step 9: the quotation purge page in the design-review
 * gallery. Synthetic props only; never in production. The page is in no menu
 * and no Settings area, so the frame marks none.
 */

const STATES: Record<string, () => ReactNode> = {
  'dc-purge-dry-run': () => inSettings(settingsOwner, PURGE_PATH, <PurgeQuotationsView preview={{ kind: 'ready', reply: PURGE_DRY_REPLY }} action={previewPurgeDoneAction} />),
  'dc-purge-refused': () => inSettings(settingsOwner, PURGE_PATH, <PurgeQuotationsView preview={{ kind: 'ready', reply: PURGE_DRY_REPLY }} action={previewPurgeRefusedAction} />),
  'dc-purge-nothing': () => inSettings(settingsOwner, PURGE_PATH, <PurgeQuotationsView preview={{ kind: 'ready', reply: PURGE_EMPTY_REPLY }} action={previewPurgeDoneAction} />),
  'dc-purge-read-failed': () => inSettings(settingsOwner, PURGE_PATH, <PurgeQuotationsView preview={{ kind: 'error' }} action={previewPurgeDoneAction} />),
  'dc-purge-no-access': () => inSettings(settingsStaffOnly, PURGE_PATH, <PurgeQuotationsNoAccessView />),
};

export function renderDcPurgeState(state: string): ReactNode | null {
  return STATES[state]?.() ?? null;
}
