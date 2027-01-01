import 'server-only';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { ViewerAccess } from '@/modules/access/policy';
import { COMPANY_NOT_KNOWN, type SessionStatus } from '../contracts';
import {
  type AuthSnapshot,
  ROUTES,
  type StaffAccessAnswer,
  decideMfaStep,
  parseSessionStatus,
  parseStaffAccess,
  routeForSessionState,
} from '../session-policy';

type ServerClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;

export interface StaffMembershipView {
  legalEntityId: string;
  legalEntityName: string;
  branchId: string;
  branchName: string;
  isHeadOffice: boolean;
  roleCode: string;
  roleName: string;
}

export interface StaffContext {
  userId: string;
  email: string;
  displayName: string;
  memberships: StaffMembershipView[];
  access: ViewerAccess;
  supabase: ServerClient;
  /**
   * session_id of the verified claims (absent if the token has none). Used
   * only as input to the staff walkthrough's one-way sign-in tag
   * (modules/walkthrough/server/quiet.ts); never sent to the browser.
   */
  sessionId?: string;
}

async function readSessionBasics(supabase: ServerClient, hadSessionCookie: boolean): Promise<AuthSnapshot> {
  // getClaims() verifies the JWT (signature + expiry). Never use getSession()
  // data from cookies for authorization.
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims as
    | { sub: string; aal?: string; amr?: Array<{ method: string; timestamp: number }> }
    | undefined;
  // nextLevel is derived from the account's verified factors; used only to pick
  // between enrollment and challenge, never to grant access.
  const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  return {
    hadSessionCookie,
    claims: claims?.sub ? { sub: claims.sub, aal: claims.aal, amr: claims.amr } : null,
    verifiedFactorCount: aal?.nextLevel === 'aal2' ? 1 : 0,
  };
}

async function hasAuthCookie(): Promise<boolean> {
  const { cookies } = await import('next/headers');
  return (await cookies()).getAll().some((c) => /^sb-.+-auth-token/.test(c.name));
}

/** For MFA/onboarding/recovery pages: requires a valid (aal1 or aal2) session. */
export async function requireSignedIn() {
  const supabase = await createSupabaseServerClient();
  const snapshot = await readSessionBasics(supabase, await hasAuthCookie());
  if (!snapshot.claims) {
    const decision = decideMfaStep(snapshot);
    redirect(decision.kind === 'redirect' ? decision.to : ROUTES.signIn);
  }
  return { supabase, snapshot, userId: snapshot.claims.sub };
}

interface VisibleBranch {
  id: string;
  name: string;
  is_head_office: boolean;
}

/**
 * The branches the access check read for one request client. The key is the
 * client object, and createSupabaseServerClient() makes a new one each time it
 * is called, so an entry never reaches another request or another person.
 */
const branchesFromAccessCheck = new WeakMap<ServerClient, VisibleBranch[]>();

/**
 * The branches the signed-in user may read (RLS). The list loaders that show
 * branch names get the ones the access check already read with the same client;
 * a client that did not pass the access check reads the table.
 */
export const visibleBranches = cache(
  async (supabase: ServerClient): Promise<{ data: VisibleBranch[] | null; error: { code?: string } | null }> => {
    const known = branchesFromAccessCheck.get(supabase);
    if (known) return { data: known, error: null };
    const { data, error } = await supabase.from('branches').select('id, name, is_head_office');
    return { data, error };
  },
);

const NO_SESSION: SessionStatus = { state: 'no_session', sessionMaxAgeSeconds: 0, policyStatus: 'proposed' };

/** Asks the database for the session decision. Throws (fails closed) on any unexpected answer. */
async function fetchSessionStatus(supabase: ServerClient): Promise<SessionStatus> {
  const { data, error } = await supabase.rpc('my_session_status');
  const status = error ? null : parseSessionStatus(data);
  if (!status) throw new Error('Could not verify your session. Please retry.');
  return status;
}

/**
 * The whole access check in one call: the session decision and, when it is
 * 'ok', the person's access, read under their own row rules. Throws (fails
 * closed) on an error, an unexpected session part or another person's answer.
 * There is no fallback to other reads: if the function is missing, staff are
 * refused, so its migration is applied before this code goes live.
 */
async function fetchStaffAccess(supabase: ServerClient, userId: string): Promise<StaffAccessAnswer> {
  const { data, error } = await supabase.rpc('my_staff_access');
  const answer = error ? null : parseStaffAccess(data, userId);
  if (!answer) throw new Error('Could not verify your session. Please retry.');
  return answer;
}

/**
 * The database session decision for status pages (/account-recovery,
 * /session-expired, ...). Never redirects. Without a verified JWT it returns
 * state 'no_session' (sessionMaxAgeSeconds 0 = not read) without a database call.
 */
export async function getMySessionStatus(): Promise<SessionStatus> {
  return (await getMySession()).status;
}

/**
 * The same decision, with the person it is about: `sub` of the verified claims
 * (the one getClaims() call), or null without a verified JWT or a valid id.
 */
export async function getMySession(): Promise<{ status: SessionStatus; userId: string | null }> {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase.auth.getClaims();
  const sub: unknown = data?.claims?.sub;
  if (!sub) return { status: NO_SESSION, userId: null };
  const userId = typeof sub === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sub) ? sub : null;
  return { status: await fetchSessionStatus(supabase), userId };
}

/** Outcome of the staff gate, shared by requireStaff() and staffForAction() so the decision cannot drift. */
type StaffDecision = { kind: 'allow'; staff: StaffContext } | { kind: 'redirect'; to: string };

/**
 * The staff gate decision itself: verified token, session decision, own profile
 * and memberships, then the access lists, in that order. Where requireStaff()
 * redirects, this returns the destination instead. Cached per request (both
 * gates share one decision); nothing is kept between requests.
 */
const decideStaff = cache(async (): Promise<StaffDecision> => {
  const supabase = await createSupabaseServerClient();
  const hadCookie = await hasAuthCookie();
  const { data: claimsData } = await supabase.auth.getClaims();
  const claims = claimsData?.claims as { sub?: string; session_id?: unknown } | undefined;
  const userId = claims?.sub;
  const sessionId = typeof claims?.session_id === 'string' && claims.session_id ? claims.session_id : undefined;
  if (!userId) {
    return { kind: 'redirect', to: hadCookie ? ROUTES.sessionExpired : ROUTES.signIn };
  }

  const { session: status, own, lists } = await fetchStaffAccess(supabase, userId);
  if (status.state !== 'ok') {
    let factors = 0;
    if (status.state === 'mfa_required') {
      const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      factors = aal?.nextLevel === 'aal2' ? 1 : 0;
    }
    const decision = routeForSessionState(status.state, factors);
    return { kind: 'redirect', to: decision.kind === 'redirect' ? decision.to : ROUTES.sessionExpired };
  }

  if (!own) throw new Error('Could not load staff access. Please retry.');
  const { profile, memberships } = own;
  if (profile?.status !== 'active' || memberships.length === 0) {
    return { kind: 'redirect', to: ROUTES.accessInactive };
  }
  if (!lists) throw new Error('Could not load staff access. Please retry.');
  branchesFromAccessCheck.set(supabase, lists.branches);
  const now = Date.now();
  const branchById = new Map(lists.branches.map((b) => [b.id, b]));
  const entityById = new Map(lists.legalEntities.map((e) => [e.id, e]));
  const roleByCode = new Map(lists.roles.map((r) => [r.code, r]));

  const staff: StaffContext = {
    userId,
    email: profile.work_email,
    displayName: profile.display_name,
    supabase,
    ...(sessionId ? { sessionId } : {}),
    memberships: memberships.map((m) => ({
      legalEntityId: m.legal_entity_id,
      legalEntityName: entityById.get(m.legal_entity_id)?.legal_name ?? COMPANY_NOT_KNOWN,
      branchId: m.branch_id,
      branchName: branchById.get(m.branch_id)?.name ?? 'Branch not known',
      isHeadOffice: Boolean(branchById.get(m.branch_id)?.is_head_office),
      roleCode: m.role_code,
      roleName: roleByCode.get(m.role_code)?.name ?? m.role_code,
    })),
    access: {
      userId,
      memberships: memberships.map((m) => ({
        legalEntityId: m.legal_entity_id,
        branchId: m.branch_id,
        roleCode: m.role_code,
      })),
      rolePermissions: lists.rolePermissions.map((rp) => ({
        roleCode: rp.role_code,
        permissionCode: rp.permission_code,
        scope: rp.scope,
      })),
      grants: lists.accessGrants
        .filter((g) => Date.parse(g.starts_at) <= now && (!g.expires_at || Date.parse(g.expires_at) > now))
        .map((g) => ({ permissionCode: g.permission_code, legalEntityId: g.legal_entity_id, branchId: g.branch_id })),
    },
  };
  return { kind: 'allow', staff };
});

/**
 * Authoritative gate for every protected page and server action. The single
 * decision is public.my_session_status() (aal2, auth time after the barrier,
 * absolute age, no open recovery case, active staff, active membership), asked
 * through public.my_staff_access().
 * Identity comes only from verified claims, never from request parameters.
 * Cached per request.
 */
export const requireStaff = cache(async (): Promise<StaffContext> => {
  const decision = await decideStaff();
  if (decision.kind === 'redirect') redirect(decision.to);
  return decision.staff;
});

/** Returned by staffForAction() when the session has ended (booking reliability B1-8). */
export const SESSION_ENDED = Symbol('session_ended');

/** The destinations that mean "the session has ended": sign in again. */
const SESSION_ENDED_ROUTES: ReadonlySet<string> = new Set([ROUTES.signIn, ROUTES.sessionExpired]);

/**
 * Same decision as requireStaff(), same order, same reads. The only difference:
 * where requireStaff() redirects to sign-in or session-expired, this returns
 * SESSION_ENDED, so a save action can answer `session` and the open form keeps
 * what was typed. Every other outcome (inactive staff, MFA needed, recovery,
 * onboarding, read failure) behaves exactly as requireStaff().
 */
export async function staffForAction(): Promise<StaffContext | typeof SESSION_ENDED> {
  const decision = await decideStaff();
  if (decision.kind === 'allow') return decision.staff;
  if (SESSION_ENDED_ROUTES.has(decision.to)) return SESSION_ENDED;
  redirect(decision.to);
}
