import { canSeeLeads, holdsPurchaseAnywhere, type ViewerAccess } from '@/modules/access/policy';
import { dealWorkFiltersFor } from '@/modules/deals/list-model';
import {
  TOUR_KEYS,
  type DueReason,
  type Tour,
  type TourKey,
  type TourState,
  type TourStep,
  type WalkthroughForViewer,
  WALKTHROUGH_OFF,
} from './contracts';
import { type StepCondition, type TourData, TOURS, stepId } from './tours';

/*
 * Pure rules of the walkthrough (plan 5.1, 5.2; walkthrough-wording.md
 * sections 1 and 3 to 10):
 *
 *   toursFor(roles)          which tours a person holds (roles from the session)
 *   resolveTour(data, ctx)   the steps and words for that person
 *   dueReason(tour, stored)  whether a tour shows by itself, and why
 *   buildWalkthrough(...)    the frame's WalkthroughForViewer
 *
 * No I/O. The server (server/load.ts) feeds it the session's memberships and
 * the database reply; the unit tests feed it fixtures.
 */

/** Role code (memberships.role_code) to its tour. Roles without a tour (e.g. viewer) get the shared tour only. */
export const ROLE_TOUR: Readonly<Record<string, Exclude<TourKey, 'everyone'>>> = {
  sales: 'sales',
  manager: 'manager',
  accounts: 'accounts',
  purchase: 'purchase',
  flight: 'flight',
  visa: 'visa',
  super_admin: 'super_admin',
};

/** The tours a person with these role codes holds, in TOUR_KEYS order; everyone gets the shared tour. */
export function toursFor(roleCodes: Iterable<string>): TourKey[] {
  const held = new Set<TourKey>(['everyone']);
  for (const code of roleCodes) {
    const key = ROLE_TOUR[code];
    if (key) held.add(key);
  }
  return TOUR_KEYS.filter((k) => held.has(k));
}

/** Facts that pick steps and wording. Built on the server only. */
export interface TourContext {
  roleCodes: ReadonlySet<string>;
  /** May open Leads (the find box is "Find a Deal or Lead"); the frame's own rule. */
  canSeeLeads: boolean;
  /** The work chips shown on this person's Deals list (dealWorkFiltersFor). */
  workFilters: readonly string[];
  /**
   * The phone_search switch: a full mobile number finds a Deal or Lead. The
   * server always sets it; absent (older callers, previews) counts as on.
   */
  phoneSearch?: boolean;
}

export function contextFor(input: {
  access: ViewerAccess;
  dealsWorkFilters: boolean;
  intakePrompt: boolean;
  phoneSearch: boolean;
}): TourContext {
  return {
    roleCodes: new Set(input.access.memberships.map((m) => m.roleCode)),
    // Same expression as shellPermissions().canSeeLeads (src/app/app/shell-permissions.ts).
    canSeeLeads: canSeeLeads(input.access) && !holdsPurchaseAnywhere(input.access),
    workFilters: dealWorkFiltersFor({ switchOn: input.dealsWorkFilters, intakePromptOn: input.intakePrompt, viewer: input.access }),
    phoneSearch: input.phoneSearch,
  };
}

export function holds(ctx: TourContext, condition: StepCondition): boolean {
  switch (condition) {
    case 'cannot_see_leads':
      return !ctx.canSeeLeads;
    case 'work_filters_on':
      return ctx.workFilters.length > 0;
    case 'needs_booking_off':
      return !ctx.workFilters.includes('needs_booking');
    case 'not_sales':
      return !ctx.roleCodes.has('sales');
    case 'phone_search_off':
      return ctx.phoneSearch === false;
  }
}

/** The tour with its steps and words for this person: conditions applied, every matching variant applied in order, no condition left. */
export function resolveTour(data: TourData, ctx: TourContext): Tour {
  const steps: TourStep[] = [];
  for (const s of data.steps) {
    if (s.showIf && !s.showIf.every((c) => holds(ctx, c))) continue;
    let title = s.title;
    let text = s.text;
    for (const v of s.variants ?? []) {
      if (!holds(ctx, v.if)) continue;
      title = v.title ?? title;
      text = v.text ?? text;
    }
    steps.push({
      id: stepId(data.key, s.n),
      target: s.target,
      ...(s.fallbackTargets ? { fallbackTargets: s.fallbackTargets } : {}),
      ...(s.phoneTarget ? { phoneTarget: s.phoneTarget } : {}),
      ...(s.placement ? { placement: s.placement } : {}),
      title,
      text,
    });
  }
  return { key: data.key, version: data.version, page: data.page, steps };
}

/** One stored row of the person's own walkthrough state (public.walkthrough_state()). */
export interface StoredTourState {
  tourKey: TourKey;
  tourVersion: number;
  state: TourState;
  /** How many times the tour was put off ('later') at this version. */
  laterCount: number;
  /** The last 'later' was marked in the current sign-in (so the second offer waits for the next sign-in). */
  laterThisSession: boolean;
}

/**
 * Whether a tour shows by itself, and why (null: only from "Show me around").
 * - no row: first time;
 * - a row for an older version: the tour changed, it shows once more;
 * - a row for a newer version (an older screen still open): never by itself;
 * - 'later' once, marked in an earlier sign-in: offered once more;
 * - 'later' twice, 'done' or 'skipped': never by itself.
 */
export function dueReason(tour: Pick<Tour, 'version'>, stored: StoredTourState | undefined): DueReason | null {
  if (!stored) return 'first_time';
  if (stored.tourVersion < tour.version) return 'new_version';
  if (stored.tourVersion > tour.version) return null;
  if (stored.state === 'later' && stored.laterCount === 1 && !stored.laterThisSession) return 'offered_again';
  return null;
}

/**
 * The frame's walkthrough for this person. `enabled` false (switch Off, or the
 * database cannot answer) gives WALKTHROUGH_OFF: nothing shows anywhere.
 */
export function buildWalkthrough(input: { enabled: boolean; ctx: TourContext; stored: readonly StoredTourState[] }): WalkthroughForViewer {
  if (!input.enabled) return WALKTHROUGH_OFF;
  const byKey = new Map(input.stored.map((s) => [s.tourKey, s]));
  const tours = toursFor(input.ctx.roleCodes).map((k) => resolveTour(TOURS[k], input.ctx)).filter((t) => t.steps.length > 0);
  const due: TourKey[] = [];
  const dueReasons: Partial<Record<TourKey, DueReason>> = {};
  for (const t of tours) {
    const reason = dueReason(t, byKey.get(t.key));
    if (reason) {
      due.push(t.key);
      dueReasons[t.key] = reason;
    }
  }
  return { enabled: true, tours, due, dueReasons };
}

/**
 * The frame's walkthrough when the sign-in already remembers "nothing shows
 * by itself" (contracts.ts WALKTHROUGH_QUIET 'none'), built without any read:
 * the tours this person holds with their page and version but no steps, and
 * nothing due. "Show me around" can name its page from it; the steps are read
 * when it is pressed (loadWalkthroughAction). Never `answered`.
 */
export function rememberedWalkthrough(roleCodes: Iterable<string>): WalkthroughForViewer {
  const tours = toursFor(roleCodes).map((k): Tour => ({ key: k, version: TOURS[k].version, page: TOURS[k].page, steps: [] }));
  return { enabled: true, tours, due: [], dueReasons: {} };
}
