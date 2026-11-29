import 'server-only';
import { cache } from 'react';
import { z } from 'zod';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { type DueTour, TOUR_KEYS, TOUR_STATES, type WalkthroughForViewer, WALKTHROUGH_OFF, dueTourForPage } from '../contracts';
import { type StoredTourState, buildWalkthrough, contextFor } from '../resolve';

/*
 * The walkthrough read (migration 20261211000300_staff_walkthrough.sql):
 * the three switch facts of the wording (Deals work filters, Needs booking,
 * phone search) come with it, so the variants are picked on the server.
 *
 * public.walkthrough_state() under the person's OWN session, which answers
 * only that person's rows and the switch. Roles come from the session
 * (requireStaff's memberships), never from the browser.
 *
 * Any error, a missing function (older database), a reply that does not
 * parse, or the switch Off gives WALKTHROUGH_OFF: nothing shows and "Show me
 * around" is hidden. Cached per request (React cache): the frame and a page
 * share one read.
 */

const StoredSchema = z.object({
  tourKey: z.enum(TOUR_KEYS),
  tourVersion: z.number().int().min(1).max(1000),
  state: z.enum(TOUR_STATES),
  laterCount: z.number().int().min(0).max(100),
  laterThisSession: z.boolean(),
});

const ReplySchema = z.object({
  enabled: z.boolean(),
  dealsWorkFilters: z.boolean(),
  intakePrompt: z.boolean(),
  phoneSearch: z.boolean(),
  tours: z.array(z.unknown()).max(TOUR_KEYS.length),
});

export interface WalkthroughRead {
  /** The database answered with a readable reply (On or Off); false after any error. */
  answered: boolean;
  enabled: boolean;
  dealsWorkFilters: boolean;
  intakePrompt: boolean;
  phoneSearch: boolean;
  stored: StoredTourState[];
}

const OFF_READ: WalkthroughRead = { answered: false, enabled: false, dealsWorkFilters: false, intakePrompt: false, phoneSearch: false, stored: [] };
const ANSWERED_OFF: WalkthroughRead = { ...OFF_READ, answered: true };

/**
 * Parses the database reply; anything unreadable is Off (not answered). A
 * readable reply with the switch Off is Off and answered. A single unreadable
 * row is dropped (that tour counts as never seen).
 */
export function parseWalkthroughState(data: unknown): WalkthroughRead {
  const reply = ReplySchema.safeParse(data);
  if (!reply.success) return OFF_READ;
  if (!reply.data.enabled) return ANSWERED_OFF;
  const stored: StoredTourState[] = [];
  for (const row of reply.data.tours) {
    const parsed = StoredSchema.safeParse(row);
    if (parsed.success) stored.push(parsed.data);
  }
  return { answered: true, enabled: true, dealsWorkFilters: reply.data.dealsWorkFilters, intakePrompt: reply.data.intakePrompt, phoneSearch: reply.data.phoneSearch, stored };
}

/** One read per request: the switch, the switch facts of the wording, and the person's own rows. */
export const readWalkthroughState = cache(async (staff: Pick<StaffContext, 'supabase'>): Promise<WalkthroughRead> => {
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('walkthrough_state');
    if (error) return OFF_READ;
    return parseWalkthroughState(data);
  } catch {
    return OFF_READ;
  }
});

/** The staff_walkthrough switch for the screens: false on Off, an older database or any error. */
export async function loadWalkthroughEnabled(staff: Pick<StaffContext, 'supabase'>): Promise<boolean> {
  return (await readWalkthroughState(staff)).enabled;
}

/**
 * Everything the frame needs for this person: their tours (steps resolved for
 * their roles and the switches), which show by themselves, and why. Used by
 * the lead in app/app/layout.tsx (skipped there once the sign-in remembers
 * "nothing to show", server/quiet.ts) and by loadWalkthroughAction ("Show me
 * around" after that); the frame picks the page with
 * dueTourForPage() / replayTourForPage() from contracts.ts.
 */
export async function loadWalkthrough(staff: Pick<StaffContext, 'supabase' | 'access'>): Promise<WalkthroughForViewer> {
  const read = await readWalkthroughState(staff);
  if (!read.enabled) return read.answered ? { ...WALKTHROUGH_OFF, answered: true } : WALKTHROUGH_OFF;
  const ctx = contextFor({ access: staff.access, dealsWorkFilters: read.dealsWorkFilters, intakePrompt: read.intakePrompt, phoneSearch: read.phoneSearch });
  return { ...buildWalkthrough({ enabled: true, ctx, stored: read.stored }), answered: true };
}

/** The tour due for this person on this page now (pathname, query ignored), or null. */
export async function loadDueTour(staff: Pick<StaffContext, 'supabase' | 'access'>, pathname: string): Promise<DueTour | null> {
  return dueTourForPage(await loadWalkthrough(staff), pathname);
}
