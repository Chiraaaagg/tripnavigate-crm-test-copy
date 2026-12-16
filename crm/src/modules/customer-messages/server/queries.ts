import 'server-only';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { MessageCommandError, adminCustomerMessages, dealCustomerMessages, dealHotelVouchers, dealMessagePrefs, taskCustomerFiles, taskCustomerMessageStatus } from '../commands';
import { LANGUAGES, MESSAGE_TYPES, PROVIDER_KEYS } from '../contracts';
import {
  AdminCustomerMessagesSchema,
  type AdminCustomerMessages,
  type DealCustomerMessages,
  type DealHotelVouchersRead,
  type DealMessagePrefs,
  type TaskCustomerFiles,
  type TaskCustomerMessageStatus,
} from '../dto';
import { CUSTOMER_MESSAGE_TEMPLATES, PREVIEW_PARAMS, previewWhatsApp, renderEmail } from '../templates';

/**
 * Customer message reads for server components (contract 5.6 R-A3, 5.10),
 * under the staff member's own session. A refusal or a database without the
 * functions maps to null (the card is hidden); anything else throws a plain
 * retry message.
 */

type Staff = Pick<StaffContext, 'supabase'>;

function quiet(error: unknown): boolean {
  return error instanceof MessageCommandError && (error.code === 'not_authorized' || error.code === 'session' || error.sqlState === 'PGRST202');
}

export async function loadDealCustomerMessages(staff: Staff, dealId: string): Promise<DealCustomerMessages | null> {
  try {
    return await dealCustomerMessages(asRpcClient(staff.supabase), dealId);
  } catch (error) {
    if (quiet(error)) return null;
    throw new Error('Could not load the messages to the customer. Please retry.');
  }
}

export async function loadTaskCustomerMessageStatus(staff: Staff, taskId: string): Promise<TaskCustomerMessageStatus | null> {
  try {
    return await taskCustomerMessageStatus(asRpcClient(staff.supabase), taskId);
  } catch (error) {
    if (quiet(error)) return null;
    throw new Error('Could not load the send state. Please retry.');
  }
}

/** Provider settings saved in the environment: names only, a boolean each (never a value). */
export function providerConfigured(env: Record<string, string | undefined> = process.env): Array<{ key: (typeof PROVIDER_KEYS)[number]; configured: boolean }> {
  return PROVIDER_KEYS.map((key) => ({ key, configured: typeof env[key] === 'string' && env[key]!.length > 0 }));
}

/** Template previews in both languages with synthetic values. */
export function templatePreviews(): AdminCustomerMessages['previews'] {
  return MESSAGE_TYPES.flatMap((type) => LANGUAGES.map((language) => {
    const tpl = CUSTOMER_MESSAGE_TEMPLATES[type][language];
    return {
      type,
      language,
      templateCode: tpl.code,
      subject: renderEmail(type, language, PREVIEW_PARAMS).subject,
      whatsappText: previewWhatsApp(type, language),
      header: tpl.header,
    };
  }));
}

/** R-A2: Super Admin only (null otherwise). */
export async function loadAdminCustomerMessages(staff: Staff, entityId: string): Promise<AdminCustomerMessages | null> {
  try {
    const db = await adminCustomerMessages(asRpcClient(staff.supabase), entityId);
    if (!db) return null;
    return AdminCustomerMessagesSchema.parse({ ...db, providers: providerConfigured(), previews: templatePreviews() });
  } catch (error) {
    if (quiet(error)) return null;
    throw new Error('Could not load the customer message settings. Please retry.');
  }
}

/** Book now / Deal: the language and WhatsApp choice with its row version (null = not allowed). */
export async function loadDealMessagePrefs(staff: Staff, dealId: string): Promise<DealMessagePrefs | null> {
  try {
    return await dealMessagePrefs(asRpcClient(staff.supabase), dealId);
  } catch (error) {
    if (quiet(error)) return null;
    throw new Error('Could not load the message settings. Please retry.');
  }
}

/** Purchase task > Customer voucher, Flight task > Boarding pass (null = not this task's department reader). */
export async function loadTaskCustomerFiles(staff: Staff, taskId: string): Promise<TaskCustomerFiles | null> {
  try {
    return await taskCustomerFiles(asRpcClient(staff.supabase), taskId);
  } catch (error) {
    if (quiet(error)) return null;
    throw new Error('Could not load the customer files. Please retry.');
  }
}

/**
 * Issues batch 6 (contract 6.8, 10.3): the Deal's "Hotel vouchers" card.
 * Null hides the card (Purchase, Flight, Visa, other Sales, a database
 * without the function). Each hotel row carries `sentAt` (latest sent time,
 * null when never sent).
 */
export async function loadDealHotelVouchers(staff: Staff, dealId: string): Promise<DealHotelVouchersRead | null> {
  try {
    return await dealHotelVouchers(asRpcClient(staff.supabase), dealId);
  } catch (error) {
    if (quiet(error)) return null;
    throw new Error('Could not load the hotel vouchers. Please retry.');
  }
}

/**
 * Issues batch 6 (contract 4 and 10.4): whether "Sales sends hotel voucher"
 * is On, for the Purchase customer voucher panel's words. Read with
 * public.dc_switches_get() under the staff member's own session (any
 * signed-in staff member). A failed or unexpected answer reads as Off, which
 * is today's panel; display only, the database decides what mark-ready does.
 */
export async function loadSalesSendsVoucher(staff: Staff): Promise<boolean> {
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('dc_switches_get', {});
    if (error || data === null || typeof data !== 'object' || Array.isArray(data)) return false;
    return (data as Record<string, unknown>).salesSendsVoucher === true;
  } catch {
    return false;
  }
}

/**
 * Issues batch 6 (contract section 4, drain rule; lead integration of 17
 * December 2026): the evidence ids of the task's vouchers that were marked
 * "Ready for customer" while "Sales sends hotel voucher" was On and never
 * queued (public.task_vouchers_held_for_sales). Only these get "Send to
 * customer" on the Purchase panel with the switch Off; every other file shows
 * today's panel. A failed read is [] (today's panel).
 */
export async function loadVouchersHeldForSales(staff: Staff, taskId: string): Promise<string[]> {
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('task_vouchers_held_for_sales', { p_task_id: taskId });
    if (error || !Array.isArray(data)) return [];
    return data.filter((x): x is string => typeof x === 'string');
  } catch {
    return [];
  }
}
