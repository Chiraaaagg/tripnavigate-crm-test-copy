'use server';

import { revalidatePath } from 'next/cache';
import { requireStaff } from '@/modules/identity/server/session';
import { withOptionalReason } from '@/modules/settings/reason';
import { VnDbError } from '@/modules/parties/server/parties-db';
import { asRpcClient } from '../commands';
import { normaliseNameReadReason } from '../name-map';
import type { NameReadSwitchActionResult } from './name-map-actions';
import { setTripDetailsRead } from './destinations-db';

/**
 * Voice-note batch (24 October 2026): "Read trip details from Bitrix" switch
 * on the Bitrix connection page (Super Admin). Same form and checks as the
 * Bitrix names switch: `state` = 'on' | 'off', `reason` (10-500 characters,
 * spaces collapsed), `confirm` = 'yes'. The database command refuses anyone
 * but a Super Admin of the company and writes the audit rows itself. The
 * switch starts off; live use needs the owner's APPROVE.
 */

const INTEGRATION_PATH = '/app/admin/integration';

const MESSAGE = {
  invalid: 'Check the highlighted fields. Nothing was changed.',
  not_authorized: 'Super Admin only. Nothing changed.',
  not_configured: 'Bitrix not set up. Nothing changed.',
  not_installed: 'Setting not available yet. Nothing changed.',
  // No clear answer from the database: the switch may have changed.
  failed: 'Save not confirmed. Reload the page to check before you try again.',
  unchanged: (on: boolean) => `Bitrix trip details already ${on ? 'on' : 'off'}. Nothing changed.`,
  on: 'Bitrix trip details switched on.',
  off: 'Bitrix trip details off. Values kept.',
} as const;

export async function setBitrixTripDetailsReadAction(
  _prev: NameReadSwitchActionResult | null,
  input: FormData,
): Promise<NameReadSwitchActionResult> {
  const staff = await requireStaff();
  // D9 / Q1 (R1): not one of the four STANDING-RULES families (it reads from Bitrix, writes nothing there):
  // the reason is optional; an empty one is saved as "No reason given" (modules/settings/reason.ts).
  const formData = withOptionalReason(input);
  const fields: Array<'state' | 'reason' | 'confirm'> = [];
  const state = formData.get('state');
  if (state !== 'on' && state !== 'off') fields.push('state');
  const reason = normaliseNameReadReason(formData.get('reason'));
  if (reason === null) fields.push('reason');
  if (formData.get('confirm') !== 'yes') fields.push('confirm');
  if (fields.length > 0) return { ok: false, code: 'invalid_input', fields, message: MESSAGE.invalid };

  // Early refusal for people without a Super Admin role anywhere (the database decides again).
  if (!staff.access.memberships.some((m) => m.roleCode === 'super_admin')) {
    return { ok: false, code: 'not_authorized', message: MESSAGE.not_authorized };
  }

  try {
    const result = await setTripDetailsRead(asRpcClient(staff.supabase), state === 'on', reason!);
    revalidatePath(INTEGRATION_PATH);
    const { changed, enabled } = result;
    return { ok: true, enabled, changed, message: changed ? (enabled ? MESSAGE.on : MESSAGE.off) : MESSAGE.unchanged(enabled) };
  } catch (error) {
    const code = error instanceof VnDbError ? error.code : null;
    // A database without the command answers PGRST202 / 42883 (no mapped token).
    const missing = error instanceof VnDbError && (error.sqlState === 'PGRST202' || error.sqlState === '42883');
    if (code === 'invalid_input') return { ok: false, code: 'invalid_input', fields: ['reason'], message: MESSAGE.invalid };
    if (code === 'not_authorized' || code === 'not_configured') return { ok: false, code, message: MESSAGE[code] };
    if (missing) return { ok: false, code: 'not_installed', message: MESSAGE.not_installed };
    return { ok: false, code: 'failed', message: MESSAGE.failed };
  }
}
