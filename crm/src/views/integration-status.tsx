import type { ReactNode } from 'react';
import {
  type InboxItemView,
  type IntakeErrorCode,
  type IntakeReasonCode,
  type FullCheckView,
  type IntegrationStatusView,
  type SourceObject,
  WORKER_HEALTH_MINUTES_PROPOSED,
} from '@/modules/integration/contracts';
import { autoSyncState, runProblems24h } from '@/modules/integration/auto-sync-state';
import type { HandoffRole } from './handoff';
import { formatIst } from './staff-views';

/*
 * Settings · Bitrix connection, Status tab: problem words, connection health,
 * the at-a-glance lines, the full check and the technical checklist. Split
 * mechanically out of integration-views.tsx (UX redesign R1); behaviour and
 * words unchanged.
 */

/**
 * Bitrix sync administration (contract §7). Layout adapted from the 21st.dev
 * "Data Refresh State" panel (29369: state pill with a distinct glyph plus text,
 * fact grid, footer actions) and "Destructive Alert with Action List" (29338:
 * one problem sentence, then the repair steps), into the existing CSS and
 * semantic HTML. Every state is text; colour is decoration.
 * See docs/implementation/phase-5/design/21st-dev-log.md.
 */

/**
 * One sync problem in plain words: what happened, who acts next and the repair.
 * `roles` empty means nobody needs to act (the CRM retries, or nothing to do).
 */
export interface ProblemCopy {
  sentence: string;
  roles: HandoffRole[];
  actor: string;
  repair: string;
  /** S-26: runbook steps for the CRM team, shown under "Details for the CRM team" (never the main line). */
  teamDetail?: string;
}

const lowerFirst = (t: string) => (t ? t[0]!.toLowerCase() + t.slice(1) : t);

/**
 * One Next line (copy G-18): "Next: {repair} · {who}" (who includes "nobody
 * yet; the CRM retries on its own"), and the CRM team's runbook steps behind a disclosure.
 */
export function ProblemNextLine({ copy }: { copy: ProblemCopy }) {
  return (
    <>
      <p className="next-line" data-slot="next-line">
        <strong>Next:</strong> {lowerFirst(copy.repair)}
        <span className="hint"> · {lowerFirst(copy.actor)}</span>
      </p>
      {copy.teamDetail ? (
        <details>
          <summary>Technical details</summary>
          <p className="mb-0">{copy.teamDetail}</p>
        </details>
      ) : null}
    </>
  );
}

export const NOBODY = 'Nobody. Nothing to do.';
export const AUTOMATIC = 'Nobody yet. The CRM tries again on its own.';

export const REASON_COPY: Record<IntakeReasonCode, ProblemCopy> = {
  not_configured: {
    sentence: 'Not copied. Incoming Deals were off or not set up then.',
    roles: ['Super Admin'],
    actor: 'A Super Admin',
    repair: 'Finish the incoming Deals setup on the server, then press Try again.',
  },
  environment_unset: {
    sentence: 'Not copied. The server was not set up when this Deal arrived.',
    roles: ['Super Admin'],
    actor: 'A Super Admin',
    repair: 'Set the environment on the server, then press Try again.',
  },
  not_eligible_category: {
    sentence: 'This Deal is in a Bitrix pipeline this CRM does not take.',
    roles: [],
    actor: NOBODY,
    repair: 'If it belongs here, move it to the trial pipeline in Bitrix.',
  },
  not_eligible_stage: {
    sentence: 'This Deal is at a Bitrix stage the CRM does not take.',
    roles: [],
    actor: NOBODY,
    repair: 'When it reaches an accepted Bitrix stage, the next check copies it.',
  },
  before_cutoff: {
    sentence: 'Made in Bitrix before the start date, so it stays in Bitrix. The start date begins at 00:00 India time.',
    roles: [],
    actor: NOBODY,
    repair: 'Nothing to fix. Deals made before the start date stay in Bitrix.',
  },
  unmapped_owner: {
    sentence: 'The responsible person in Bitrix is not linked to CRM staff.',
    roles: ['Super Admin'],
    actor: 'A Super Admin',
    repair: 'Link their Bitrix user to their CRM staff, then press Try again.',
  },
  owner_not_in_pilot_branch: {
    sentence: 'The responsible person is not active staff of the trial branch.',
    roles: ['Super Admin'],
    actor: 'A Super Admin',
    repair: 'Add them to the trial branch or move the Bitrix Deal. Then press Try again.',
  },
  invalid_source_data: {
    sentence: 'Bitrix sent this Deal with a missing or too long title, or a wrong Deal number.',
    roles: ['Sales', 'Super Admin'],
    actor: 'The Sales owner fixes it in Bitrix. A Super Admin tries again',
    repair: 'Correct the title in Bitrix, then press Try again.',
  },
  source_deal_not_found: {
    sentence: 'Bitrix says this Deal does not exist or the CRM cannot read it.',
    roles: ['Super Admin'],
    actor: 'A Super Admin',
    repair: 'Check the Deal in Bitrix. If it exists, check the CRM\'s Bitrix access and Try again.',
  },
  stale_ignored: {
    sentence: 'An older version of a Deal. The CRM already has a newer one.',
    roles: [],
    actor: NOBODY,
    repair: 'Nothing to fix.',
  },
  reference_conflict: {
    sentence: 'The CRM reference this Bitrix Deal needs is already used by another Deal.',
    roles: ['Super Admin'],
    actor: 'A Super Admin, with the CRM team',
    repair: 'Find the CRM Deal with that reference and fix the duplicate, then press Try again.',
  },
  not_in_manifest: {
    sentence: 'This Bitrix record is not on the owner-approved import list, so it was not copied.',
    roles: [],
    actor: 'Nobody. It stays in Bitrix only.',
    repair:
      'Nothing to fix. To import it, the CRM team makes a new approved import list. Try again cannot add it.',
    teamDetail: 'Create the new approved import list with the manifest command.',
  },
  outside_manifest_scope: {
    sentence:
      'Not copied. Bitrix now shows a different source or a date outside the approved list.',
    roles: ['Super Admin'],
    actor: 'A Super Admin, with the owner',
    repair:
      'Check the record in Bitrix. If the source changed by mistake, fix it and press Try again. If it is outside the approved list, leave it in Bitrix.',
  },
  scope_changed: {
    sentence:
      'The CRM has this record under another company or branch, so the update was held. The CRM record did not change.',
    roles: ['Super Admin'],
    actor: 'A Super Admin, with the owner',
    repair:
      'Ask the owner which branch this record belongs to. Fix the setup, then press Try again. The CRM never moves a record to another company or branch.',
  },
  owner_not_eligible: {
    sentence:
      'The Bitrix responsible person is not active Sales in the trial branch. It stays in Bitrix.',
    roles: [],
    actor: NOBODY,
    repair:
      'Nothing to fix. To add them, link their Bitrix user and add them to the trial branch. The record comes in when it next changes in Bitrix.',
  },
};

/** Another word for "Deal" and "Deals" in a sentence; "Incoming Deals" is the name of the setup and stays. */
function swapDealWord(text: string, word: 'Lead' | 'record'): string {
  return text.replace(/\b(incoming )?deal(s?)\b/gi, (found: string, name: string | undefined, plural: string, at: number) => {
    if (name) return found;
    const startsSentence = at === 0 || /[.?!] $/.test(text.slice(0, at));
    return `${word === 'record' && startsSentence ? 'Record' : word}${plural}`;
  });
}

/**
 * Phase 6: the copy above names a "deal". For a Bitrix Lead row the same
 * sentence names a "lead", so staff never read a Lead as a Deal.
 */
export function copyForObject(copy: ProblemCopy, sourceObject: SourceObject | undefined): ProblemCopy {
  if (sourceObject !== 'lead') return copy;
  const swap = (text: string) => swapDealWord(text, 'Lead');
  return { ...copy, sentence: swap(copy.sentence), actor: swap(copy.actor), repair: swap(copy.repair) };
}

/** "Lead" or "Deal": absent means Deal (rows recorded before Phase 6). */
export function objectLabel(sourceObject: SourceObject | undefined): 'Lead' | 'Deal' {
  return sourceObject === 'lead' ? 'Lead' : 'Deal';
}

export const ERROR_COPY: Record<IntakeErrorCode, ProblemCopy> = {
  provider_timeout: {
    sentence: 'Bitrix did not answer within 10 seconds.',
    roles: [],
    actor: AUTOMATIC,
    repair: 'If it stops after all tries, check that Bitrix is up, then press Try again.',
  },
  provider_unavailable: {
    sentence: 'Bitrix was unavailable (server error or no connection).',
    roles: [],
    actor: AUTOMATIC,
    repair: 'If it stops after all tries, check that Bitrix is up, then press Try again.',
  },
  provider_rate_limited: {
    sentence: 'Bitrix asked the CRM to slow down (rate limit).',
    roles: [],
    actor: AUTOMATIC,
    repair: 'Nothing to fix unless it stops after all tries. Then press Try again.',
  },
  provider_auth_failed: {
    sentence: 'Bitrix rejected the CRM’s access credential, so no Deal can be read.',
    roles: ['Super Admin'],
    actor: 'A Super Admin with Bitrix access',
    repair: 'The CRM team needs to fix the Bitrix login.',
    teamDetail: 'Save a new Bitrix webhook, then try the stopped Deals again.',
  },
  provider_bad_response: {
    sentence: 'Bitrix sent a reply the CRM could not read.',
    roles: ['Super Admin'],
    actor: 'A Super Admin',
    repair: 'Try again once. If it fails, send the Bitrix Deal number to the CRM team.',
  },
  internal_error: {
    sentence: 'The CRM hit an internal error while copying this Deal. Details are in the server log.',
    roles: ['Super Admin'],
    actor: 'A Super Admin, with the CRM team',
    repair: 'Send the Bitrix Deal number to the CRM team and try again after they fix it.',
  },
};

/**
 * A code this page does not know (the database may be newer than the app):
 * neutral text instead of a crash, and an admin asks before retrying.
 */
export const UNKNOWN_REASON_COPY: ProblemCopy = {
  sentence: 'The CRM recorded a reason this page cannot explain yet.',
  roles: ['Super Admin'],
  actor: 'A Super Admin, with the CRM team',
  repair: 'Ask the CRM team what this reason means before pressing Try again.',
};
export const UNKNOWN_ERROR_COPY: ProblemCopy = {
  sentence: 'The CRM recorded an error this page cannot explain yet.',
  roles: ['Super Admin'],
  actor: 'A Super Admin, with the CRM team',
  repair: 'Ask the CRM team what this error means before pressing Try again.',
};

/** Copy for a stored reason code; unknown codes get UNKNOWN_REASON_COPY. */
export function reasonCopyFor(code: string): ProblemCopy {
  return Object.prototype.hasOwnProperty.call(REASON_COPY, code) ? REASON_COPY[code as IntakeReasonCode] : UNKNOWN_REASON_COPY;
}
/** Copy for a stored error code; unknown codes get UNKNOWN_ERROR_COPY. */
export function errorCopyFor(code: string): ProblemCopy {
  return Object.prototype.hasOwnProperty.call(ERROR_COPY, code) ? ERROR_COPY[code as IntakeErrorCode] : UNKNOWN_ERROR_COPY;
}

/** One-sentence texts (kept for callers that need only the sentence). */
export const REASON_TEXT = Object.fromEntries(
  Object.entries(REASON_COPY).map(([code, copy]) => [code, copy.sentence]),
) as Record<IntakeReasonCode, string>;
export const ERROR_TEXT = Object.fromEntries(
  Object.entries(ERROR_COPY).map(([code, copy]) => [code, copy.sentence]),
) as Record<IntakeErrorCode, string>;


export const ENVIRONMENT_LABEL: Record<IntegrationStatusView['environment'], string> = {
  unset: 'Not set',
  test: 'Test',
  staging: 'Staging',
  operational: 'Operational',
};

const PROVIDER_ERRORS: ReadonlySet<IntakeErrorCode> = new Set([
  'provider_timeout',
  'provider_unavailable',
  'provider_rate_limited',
  'provider_auth_failed',
]);

export type Tone = 'ok' | 'warn' | 'danger';
export interface Health {
  /** S-25: the technical cause, shown under "Details for the CRM team". */
  detail?: string;
  tone: Tone;
  glyph: string;
  label: string;
}

/**
 * Most recent provider failure among rows that still need attention, if any.
 * A rejected credential wins over newer transient failures: it never fixes itself.
 */
export function latestProviderFailure(items: InboxItemView[]): InboxItemView | null {
  let latest: InboxItemView | null = null;
  for (const item of items) {
    if (!item.lastErrorCode || !PROVIDER_ERRORS.has(item.lastErrorCode) || !item.lastErrorAt) continue;
    if (item.status !== 'failed' && item.status !== 'dead_letter') continue;
    const isAuth = item.lastErrorCode === 'provider_auth_failed';
    const latestAuth = latest?.lastErrorCode === 'provider_auth_failed';
    if (!latest || (isAuth && !latestAuth) || (isAuth === latestAuth && Date.parse(item.lastErrorAt) > Date.parse(latest.lastErrorAt ?? '')))
      latest = item;
  }
  return latest;
}

const WINDOW_MS = WORKER_HEALTH_MINUTES_PROPOSED * 60_000;

export function olderThan(iso: string | null, now: number, ms: number): boolean {
  if (!iso) return false;
  const time = Date.parse(iso);
  return !Number.isNaN(time) && now - time > ms;
}

export const OUTCOME_LABEL: Record<NonNullable<IntegrationStatusView['lastWorkerOutcome']>, string> = {
  ok: 'Done',
  partial: 'Done · some items left',
  provider_error: 'Failed: Bitrix could not be reached',
  internal_error: 'Failed: internal error (see server log)',
};

/**
 * Headline state. "Receiving deals" needs positive evidence (contract §12 M2):
 * a recent ok/partial worker run, no backlog older than the window, the worker
 * secret present and exactly one enabled configuration. Anything else is named.
 */
/** Settings · System health: the Bitrix updates headline in the S-25 words (no cause, no counts). */
export function integrationHealthSummary(status: IntegrationStatusView, now: number): { label: string; tone: Tone } {
  const h = integrationHealth(status, now, latestProviderFailure(status.attention));
  return { label: h.label, tone: h.tone };
}

export function integrationHealth(status: IntegrationStatusView, now: number, providerFailure: InboxItemView | null): Health {
  if (status.enabledConfigCount > 1)
    return { tone: 'danger', glyph: '✕', label: 'Not set up correctly', detail: 'More than one setup is on, so nothing comes in.' };
  if (!status.configured) return { tone: 'danger', glyph: '✕', label: 'Not set up', detail: 'Incoming Deals are not set up, so they are off.' };
  if (!status.workerSecretPresent) return { tone: 'danger', glyph: '✕', label: 'Updates cannot run', detail: 'The worker secret is missing on the server.' };
  if (!status.lastWorkerRunAt) return { tone: 'danger', glyph: '✕', label: 'Updates never ran', detail: 'No worker run is recorded.' };
  if (olderThan(status.lastWorkerRunAt, now, WINDOW_MS))
    return { tone: 'danger', glyph: '◷', label: 'Updates stopped', detail: `No worker run since ${formatIst(status.lastWorkerRunAt)}.` };
  if (providerFailure?.lastErrorCode === 'provider_auth_failed')
    return { tone: 'danger', glyph: '!', label: 'Bitrix login refused', detail: 'Bitrix rejected the inbound webhook credential (provider_auth_failed).' };
  if (status.lastWorkerOutcome === 'provider_error' || providerFailure)
    return { tone: 'danger', glyph: '!', label: 'Bitrix not responding', detail: 'The last worker run or a Deal read could not reach Bitrix.' };
  if (status.lastWorkerOutcome !== 'ok' && status.lastWorkerOutcome !== 'partial')
    return { tone: 'danger', glyph: '!', label: 'Last update failed', detail: 'The last worker run did not complete.' };
  if (status.oldestPendingAt && olderThan(status.oldestPendingAt, now, WINDOW_MS))
    return { tone: 'warn', glyph: '◷', label: `Updates delayed since ${formatIst(status.oldestPendingAt)}`, detail: 'Bitrix events are waiting longer than the worker window.' };
  // Never "Receiving deals" while runs of the last 24 hours failed.
  const problems = runProblems24h(status.autoSync);
  if (problems && problems.failedRuns > 0)
    return { tone: 'warn', glyph: '!', label: `${problems.failedRuns} ${problems.failedRuns === 1 ? 'update' : 'updates'} failed today`, detail: `${problems.failedRuns} failed Bitrix update run(s) in the last 24 hours.` };
  return { tone: 'ok', glyph: '✓', label: 'Receiving Deals' };
}

export function StatusPill({ health }: { health: Health }) {
  return (
    <span className={`status-pill ${health.tone}`}>
      <span aria-hidden="true" className="status-glyph">
        {health.glyph}
      </span>
      {health.label}
    </span>
  );
}

function Check({ ok, children, detail }: { ok: boolean; children: ReactNode; detail: string }) {
  return (
    <li className={ok ? 'check-ok' : 'check-missing'}>
      <span aria-hidden="true" className="status-glyph">
        {ok ? '✓' : '✕'}
      </span>
      <span>
        <strong>{children}: </strong>
        {detail}
      </span>
    </li>
  );
}

export function HealthChecklist({ status, now }: { status: IntegrationStatusView; now: number }) {
  const hasConfigRow = status.portalDomain !== null || status.enabledConfigCount > 0;
  const envSet = status.environment !== 'unset';
  const switchedOn = status.configured
    ? 'Yes'
    : status.enabledConfigCount > 1
      ? `No. ${status.enabledConfigCount} setups are on. Exactly one is allowed`
      : !hasConfigRow
        ? 'No. There is no incoming Deals setup yet'
        : !envSet
          ? 'No. The environment is not set'
          : 'No. The incoming Deals setup is switched off';
  const workerRecent = status.lastWorkerRunAt !== null && !olderThan(status.lastWorkerRunAt, now, WINDOW_MS);
  const workerOk = workerRecent && (status.lastWorkerOutcome === 'ok' || status.lastWorkerOutcome === 'partial');
  const workerDetail = !status.lastWorkerRunAt
    ? 'Never. Background updates are not running yet'
    : `${formatIst(status.lastWorkerRunAt)}, ${status.lastWorkerOutcome ? OUTCOME_LABEL[status.lastWorkerOutcome] : 'outcome not recorded'}${
        workerRecent ? '' : ` (more than ${WORKER_HEALTH_MINUTES_PROPOSED} minutes ago)`
      }`;
  const backlogOld = olderThan(status.oldestPendingAt, now, WINDOW_MS);
  const backlogDetail = !status.oldestPendingAt
    ? 'Nothing waiting'
    : `Oldest waiting item received ${formatIst(status.oldestPendingAt)}${
        backlogOld ? ` (more than ${WORKER_HEALTH_MINUTES_PROPOSED} minutes)` : ''
      }`;
  return (
    <ul className="checklist" aria-label="Bitrix health checks">
      <Check ok={status.credentialPresent} detail={status.credentialPresent ? 'Present on the server' : 'Missing on the server'}>
        Bitrix credential
      </Check>
      <Check ok={hasConfigRow} detail={hasConfigRow ? 'Present' : 'Missing: portal, pipeline, stages, cutoff, trial branch'}>
        Incoming Deals setup
      </Check>
      <Check ok={envSet} detail={envSet ? ENVIRONMENT_LABEL[status.environment] : 'Not set'}>
        Deployment environment
      </Check>
      <Check ok={status.configured && status.enabledConfigCount === 1} detail={switchedOn}>
        Incoming Deals on
      </Check>
      <Check ok={status.workerSecretPresent} detail={status.workerSecretPresent ? 'Present on the server' : 'Missing on the server'}>
        Background update setting
      </Check>
      <Check ok={workerOk} detail={workerDetail}>
        Last background update
      </Check>
      <Check ok={!backlogOld} detail={backlogDetail}>
        Backlog
      </Check>
    </ul>
  );
}

const SYNC_OUTCOME_TEXT: Record<NonNullable<IntegrationStatusView['lastSyncOutcome']>, string> = {
  ok: 'Bitrix was read.',
  partial: 'Bitrix was read, but more changes were waiting; the next run continues.',
  provider_error: 'Bitrix could not be reached. Waiting Deals are kept and the next run tries again.',
  internal_error: 'The CRM hit an internal error during the Bitrix update. The next run tries again.',
};

/** "Auto sync running · last run 12 s ago" or "⚠ Auto sync stopped since 13:21 — reason". */
function AutoSyncLine({ status, now }: { status: IntegrationStatusView; now: number }) {
  const state = autoSyncState(status.autoSync, now);
  if (state.kind === 'unknown') return null;
  if (state.kind === 'paused') {
    return (
      <p className="message info" role="status">
        Automatic Bitrix update is paused, so switch it on in settings.
      </p>
    );
  }
  if (state.kind === 'running') {
    return (
      <p className="message success" role="status">
        <span aria-hidden="true">✓ </span>Auto Bitrix update running · last run {state.lastRunSecondsAgo} s ago
      </p>
    );
  }
  return (
    <p className="message error" role="alert">
      <strong>
        <span aria-hidden="true">⚠ </span>Auto Bitrix update stopped{state.since ? ` since ${formatIst(state.since)}` : ''}
      </strong>{' '}
      · {state.reason} &quot;Check Bitrix now&quot; still works.
    </p>
  );
}

/** Failed and partial runs of the last 24 hours, in plain words; nothing when every run was clean. */
export function RunProblemsLine({ status }: { status: IntegrationStatusView }) {
  const problems = runProblems24h(status.autoSync);
  if (!problems) return null;
  const items =
    problems.itemsFailed + problems.itemsDeadLettered > 0
      ? ` Those runs could not check ${problems.itemsFailed + problems.itemsDeadLettered} item(s) as saved. Any not saved are tried again on their own${
          problems.itemsDeadLettered > 0 ? `, except ${problems.itemsDeadLettered} stopped for good (see "Needs attention")` : ''
        }.`
      : '';
  if (problems.failedRuns > 0) {
    return (
      <p className="message error" role="alert">
        <strong>
          <span aria-hidden="true">⚠ </span>
          {problems.failedRuns} Bitrix updates failed in the last 24 hours
        </strong>
        {problems.lastFailedAt ? ` (last at ${formatIst(problems.lastFailedAt)})` : ''}.
        {problems.partialRuns > 0 ? ` ${problems.partialRuns} more finished only part of their work.` : ''}
        {items}
      </p>
    );
  }
  if (problems.partialRuns > 0) {
    return (
      <p className="hint" role="status">
        {problems.partialRuns} Bitrix updates in the last 24 hours finished partly, and the next one continues.
        {items}
      </p>
    );
  }
  return null;
}

/** Bitrix count for the current settings vs the available deals. */
function bitrixComparison(status: IntegrationStatusView): { text: string; ok: boolean } | null {
  const available = status.crmDeals;
  const last = status.fullCheck?.last;
  const fromCheck = last && last.matchesSettings ? last.bitrix : null;
  const bitrix = status.bitrixNow ?? fromCheck;
  if (available === undefined || bitrix === null || bitrix === undefined) return null;
  const kept = status.keptOutsideStages ?? 0;
  const diff = available - kept - bitrix;
  return diff === 0 ? { text: `${bitrix} ✓`, ok: true } : { text: `${bitrix} (difference ${diff > 0 ? '+' : ''}${diff})`, ok: false };
}

/** Automatic sync summary: status, available deals vs Bitrix, waiting items, problems in plain words. */
export function SyncAtAGlance({
  status,
  now,
  emailAlertsConfigured,
}: {
  status: IntegrationStatusView;
  now: number;
  emailAlertsConfigured?: boolean;
}) {
  const waiting = (status.counts.pending ?? 0) + (status.counts.processing ?? 0) + (status.counts.failed ?? 0);
  const problems = (status.counts.needs_review ?? 0) + (status.counts.dead_letter ?? 0);
  const compare = bitrixComparison(status);
  const kept = status.keptOutsideStages ?? 0;
  return (
    <section className="mt-1" aria-label="Deals in CRM and Bitrix">
      <AutoSyncLine status={status} now={now} />
      <RunProblemsLine status={status} />
      {emailAlertsConfigured === false ? (
        <p className="hint" role="note">
          Email alerts are off: problems show only on this page.
        </p>
      ) : null}
      <dl className="stat-grid" aria-label="Automatic Bitrix update">
        <div className="stat">
          <dt>Available Deals</dt>
          <dd>{status.crmDeals ?? '—'}</dd>
        </div>
        <div className="stat">
          <dt>Bitrix (current settings)</dt>
          <dd>{compare ? compare.text : 'did not load'}</dd>
        </div>
        <div className="stat">
          <dt>Waiting to update</dt>
          <dd>{waiting}</dd>
        </div>
        <div className="stat">
          <dt>Need attention</dt>
          <dd>{problems}</dd>
        </div>
      </dl>
      <p className="hint mb-0" role="status">
        Deals in the CRM: {status.crmDeals ?? '—'}, same as the Deals page.
      </p>
      <details>
        <summary>Why?</summary>
        <p className="hint mb-0">
        Deals in the CRM now, after start date, pipelines and stages.
        {kept > 0 ? ` Includes ${kept} Deals that moved to an unticked Stage after import.` : ''}{' '}
        {status.lastRun
          ? `Last run: ${status.lastRun.fetched} fetched, ${status.lastRun.created} new, ${status.lastRun.updated} updated (${formatIst(status.lastRun.at)}).`
          : ''}{' '}
        {status.lastSyncOutcome ? SYNC_OUTCOME_TEXT[status.lastSyncOutcome] : 'No Bitrix update has run yet.'}{' '}
        {problems > 0 ? `${problems} Deals could not be saved. See "Needs attention".` : ''}
        </p>
      </details>
    </section>
  );
}

const CHECK_REASON: Record<NonNullable<FullCheckView['running']>['reason'], string> = {
  settings_changed: 'after the Bitrix update settings were saved',
  manual: 'requested with Check Bitrix now',
  daily: 'daily check',
};

/** Bitrix vs CRM: progress of the full resync and the result of the last complete one. */
export function FullCheck({ check, crmDeals }: { check: FullCheckView | null | undefined; crmDeals: number | undefined }) {
  const running = check?.running ?? null;
  const last = check?.last ?? null;
  return (
    <div className="action-block" aria-labelledby="full-check-heading">
      <h3 id="full-check-heading">Record counts</h3>
      {running ? (
        <p className="message info" role="status">
          {running.listingDone
            ? `Full Bitrix update running (${CHECK_REASON[running.reason]}), saving the last of ${running.scanned} Deals.`
            : `Full Bitrix update running (${CHECK_REASON[running.reason]}), ${running.scanned}${
                running.bitrixTotal !== null ? ` of ${running.bitrixTotal}` : ''
              } Deals checked so far.`}
        </p>
      ) : null}
      {last ? (
        <p className={last.inSync ? 'mb-0' : 'message error'} role="status">
          <strong>
            Bitrix: {last.bitrix} · CRM: {last.crm - last.keptAfterStageMove}
            {last.inSync ? ' · ✓ counts match' : ' · counts do not match'}
          </strong>{' '}
          (full check {formatIst(last.finishedAt)}).
          {last.keptAfterStageMove > 0
            ? ` Also keeps ${last.keptAfterStageMove} Deals that moved to an unticked Stage in Bitrix.`
            : ''}
          {last.missing > 0 ? ` ${last.missing} Bitrix Deals are not in the CRM yet. See "Needs attention".` : ''}
          {last.extra > 0
            ? ` ${last.extra} CRM Deals were not listed by Bitrix and were read again.`
            : ''}
        </p>
      ) : running ? null : (
        <p className="mb-0">No full check has run yet. It runs once a day and after settings change.</p>
      )}
      {crmDeals !== undefined ? (
        <p className="hint mb-0">
          Available Deals now: <strong>{crmDeals}</strong> (the same number as the Deals page).
        </p>
      ) : null}
    </div>
  );
}

export interface SyncProblem {
  key: string;
  tone: 'danger' | 'warn';
  copy: ProblemCopy;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Page-level problems, most urgent first. Empty means nothing needs a person. */
export function syncProblems(status: IntegrationStatusView, now: number): SyncProblem[] {
  const out: SyncProblem[] = [];
  const admin: HandoffRole[] = ['Super Admin'];
  if (status.enabledConfigCount > 1) {
    out.push({
      key: 'multiple-configs',
      tone: 'danger',
      copy: {
        sentence: `${status.enabledConfigCount} Incoming Deals setups are on, so every Bitrix Deal is refused.`,
        roles: admin,
        actor: 'A Super Admin',
        repair: 'Switch off all but one Bitrix setup on the server.',
      },
    });
  } else if (!status.configured) {
    out.push({
      key: 'not-configured',
      tone: 'danger',
      copy: {
        sentence: 'Incoming Deals is not set up or is off, so no Bitrix Deal is copied.',
        roles: admin,
        actor: 'A Super Admin',
        repair: 'The CRM team finishes the setup on the server. It cannot be changed from this page.',
        teamDetail: 'Finish the Bitrix setup on the server, following the trial runbook.',
      },
    });
  }
  if (!status.workerSecretPresent) {
    out.push({
      key: 'worker-secret',
      tone: 'danger',
      copy: {
        sentence: 'Background updates cannot run: a server setting is missing.',
        roles: admin,
        actor: 'A Super Admin',
        repair: 'The CRM team adds the missing setting on the server.',
        teamDetail: 'Add the worker secret to the server secret store.',
      },
    });
  }
  if (status.configured && status.workerSecretPresent) {
    if (!status.lastWorkerRunAt || olderThan(status.lastWorkerRunAt, now, WINDOW_MS)) {
      out.push({
        key: 'worker-down',
        tone: 'danger',
        copy: {
          sentence: status.lastWorkerRunAt
            ? `Background updates have not run since ${formatIst(status.lastWorkerRunAt)}, so new Bitrix Deals wait and are not copied.`
            : 'Background updates have never run, so new Bitrix Deals wait and are not copied.',
          roles: admin,
          actor: 'A Super Admin',
          repair: `The CRM team restarts background updates; this page then shows an update in the last ${WORKER_HEALTH_MINUTES_PROPOSED} minutes.`,
          teamDetail: 'Start the Bitrix update timer, then check its last run.',
        },
      });
    }
  }
  const stuck = status.attention.filter((i) => i.status === 'failed' || i.status === 'dead_letter');
  if (stuck.some((i) => i.lastErrorCode === 'provider_auth_failed')) {
    out.push({ key: 'auth', tone: 'danger', copy: ERROR_COPY.provider_auth_failed });
  } else if (status.lastWorkerOutcome === 'provider_error' || latestProviderFailure(status.attention)) {
    out.push({
      key: 'provider',
      tone: 'warn',
      copy: {
        sentence: 'Bitrix is not responding. Affected Deals are tried again automatically.',
        roles: [],
        actor: AUTOMATIC,
        repair: 'If Deals stay stopped, check Bitrix is up. Then try them again under Needs attention.',
      },
    });
  }
  const dead = status.counts.dead_letter ?? 0;
  if (dead > 0) {
    out.push({
      key: 'dead-letter',
      tone: 'danger',
      copy: {
        sentence: `${plural(dead, 'deal', 'deals')} stopped after using all tries and will not be tried again on ${dead === 1 ? 'its' : 'their'} own.`,
        roles: admin,
        actor: 'A Super Admin',
        repair: 'Fix the cause shown on each row under Needs attention, then press Try again.',
      },
    });
  }
  const review = status.counts.needs_review ?? 0;
  if (review > 0) {
    out.push({
      key: 'needs-review',
      tone: 'warn',
      copy: {
        sentence: `${plural(review, 'deal needs', 'deals need')} a person to fix something before ${review === 1 ? 'it' : 'they'} can be copied.`,
        roles: admin,
        actor: 'A Super Admin',
        repair: 'Read each row under Needs attention, fix the cause, then press Try again.',
      },
    });
  }
  const failed = status.counts.failed ?? 0;
  if (failed > 0) {
    out.push({
      key: 'failed',
      tone: 'warn',
      copy: {
        sentence: `${plural(failed, 'deal', 'deals')} failed and will be tried again automatically.`,
        roles: [],
        actor: AUTOMATIC,
        repair: 'Nothing to do yet. Rows that run out of tries need a Super Admin.',
      },
    });
  }
  return out;
}

/** Phase 6: with an import list the inbox holds Leads and Deals, so page-level problems say "record". */
export function asRecords(problem: SyncProblem): SyncProblem {
  const swap = (text: string) => swapDealWord(text, 'record');
  const { copy } = problem;
  return { ...problem, copy: { ...copy, sentence: swap(copy.sentence), repair: swap(copy.repair) } };
}

export function SyncProblemList({ problems }: { problems: SyncProblem[] }) {
  return (
    <section className="panel" aria-labelledby="problems-heading">
      <h2 id="problems-heading">What needs fixing</h2>
      {problems.length === 0 ? (
        <p className="mb-0" role="status">
          <span aria-hidden="true" className="status-glyph problem-ok-glyph">
            ✓
          </span>{' '}
          No Bitrix update problems now.
        </p>
      ) : (
        <ul className="problem-list">
          {problems.map((p) => (
            <li key={p.key} className={`problem problem-${p.tone}`}>
              <span aria-hidden="true" className="problem-glyph">
                {p.tone === 'danger' ? '!' : '◷'}
              </span>
              <div className="problem-body">
                <p className="problem-title">
                  <span className="visually-hidden">{p.tone === 'danger' ? 'Problem: ' : 'Warning: '}</span>
                  {p.copy.sentence}
                </p>
                <ProblemNextLine copy={p.copy} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
