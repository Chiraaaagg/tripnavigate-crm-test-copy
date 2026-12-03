'use server';

import { PURGE_REFUSAL_TEXT, purgeDoneText } from '@/modules/maintenance/purge';
import type { PurgeFormState } from '@/modules/maintenance/server/purge-actions';
import { PURGE_DONE_FILES, PURGE_DONE_REPLY } from './dc-purge-fixtures';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY. Stand-in actions for the quotation purge
 * page: they read nothing, write nothing and return fixed answers. The gallery
 * page itself is a 404 outside local preview mode.
 */

async function settle<T>(value: T): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return value;
}

export async function previewPurgeRefusedAction(_prev: PurgeFormState, formData: FormData): Promise<PurgeFormState> {
  const values = { reason: String(formData.get('reason') ?? ''), confirm: String(formData.get('confirm') ?? '') };
  return settle({ status: 'error', message: PURGE_REFUSAL_TEXT.not_authorized, values });
}

export async function previewPurgeDoneAction(): Promise<PurgeFormState> {
  return settle({
    status: 'success',
    message: purgeDoneText(PURGE_DONE_REPLY, PURGE_DONE_FILES),
    values: { reason: '', confirm: '' },
    done: { reply: PURGE_DONE_REPLY, files: PURGE_DONE_FILES },
  });
}
