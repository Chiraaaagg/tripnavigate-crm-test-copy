import Link from 'next/link';
import { AuthCard } from '@/components/AuthCard';
import { PushSignOutForm } from '@/components/PushSignOutForm';
import type { FormState } from '@/lib/forms';
import type { OwnRecoveryView } from '@/modules/identity/contracts';
import { signOutAction } from '@/modules/identity/server/actions';
import { CopyCodeButton, RegisterRecoveryFactorForm } from './recovery-forms';

const STEPS = [
  'Super Admin starts authenticator reset',
  'Set up a new authenticator',
  'Read your code to the Super Admin',
  'Sign in again with the new authenticator',
] as const;

const STEP_FOR: Record<OwnRecoveryView['status'], number> = {
  provider_pending: 0,
  provider_failed: 0,
  awaiting_reenrollment: 1,
  awaiting_admin_confirmation: 2,
  completed: 3,
};

/** Numbered progress (text carries the state; colour is decoration). */
function RecoverySteps({ status }: { status: OwnRecoveryView['status'] }) {
  const current = STEP_FOR[status];
  return (
    <ol className="step-indicator" aria-label="Reset progress">
      {STEPS.map((label, i) => {
        const state = i < current || status === 'completed' ? 'done' : i === current ? 'current' : 'todo';
        return (
          <li key={label} className={`step-${state}`} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="step-number" aria-hidden="true">
              {i + 1}
            </span>
            <span>
              {label}
              <span className="visually-hidden">
                {state === 'done' ? ' (done)' : state === 'current' ? ' (current step)' : ' (not started)'}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function SignOutButton() {
  return (
    <PushSignOutForm action={signOutAction} className="mt-15">
      <button type="submit" className="button secondary">
        Sign out
      </button>
    </PushSignOutForm>
  );
}

const BLOCKED_NOTE =
  'While authenticator reset is open, this account cannot use the CRM on any device.';

/** What a staff member under authenticator recovery sees, by case status. */
export function AccountRecoveryView({
  recovery,
  registerInitialState,
}: {
  recovery: OwnRecoveryView | null;
  /** Preview gallery only. */
  registerInitialState?: FormState;
}) {
  if (!recovery) {
    return (
      <AuthCard title="No authenticator reset">
        <p>Your account is not under authenticator reset.</p>
        <Link className="button" href="/app">
          Go to Home
        </Link>
        <SignOutButton />
      </AuthCard>
    );
  }

  switch (recovery.status) {
    case 'provider_pending':
    case 'provider_failed':
      return (
        <AuthCard title="Authenticator reset">
          <RecoverySteps status={recovery.status} />
          <div className="message info" role="status">
            Your Super Admin started the reset. Wait for them to finish.
          </div>
          <p>{BLOCKED_NOTE}</p>
          <p>Your Super Admin will tell you when to sign in again.</p>
          <SignOutButton />
        </AuthCard>
      );
    case 'awaiting_reenrollment':
      return (
        <AuthCard title="Set up a new authenticator">
          <RecoverySteps status={recovery.status} />
          <div className="message info" role="status">
            Old authenticator removed. Set up a new one.
          </div>
          <p>{BLOCKED_NOTE}</p>
          <ol className="steps">
            <li>
              <Link href="/mfa/enroll">Set up authenticator</Link>.
            </li>
            <li>Come back to this page and get your confirmation code.</li>
            <li>Read the code to your Super Admin in the way you agreed.</li>
          </ol>
          <RegisterRecoveryFactorForm caseId={recovery.caseId} initialState={registerInitialState} />
          <SignOutButton />
        </AuthCard>
      );
    case 'awaiting_admin_confirmation':
      return (
        <AuthCard title="Read code aloud">
          <RecoverySteps status={recovery.status} />
          {recovery.confirmationCode ? (
            <>
              <h2>Your confirmation code</h2>
              <p className="confirmation-code" data-testid="confirmation-code">
                {recovery.confirmationCode}
              </p>
              <CopyCodeButton code={recovery.confirmationCode} />
              <ol className="steps">
                <li>
                  Contact your Super Admin in the way you agreed. Do not send the code by email or chat.
                </li>
                <li>Read the code to them so they can check who you are.</li>
                <li>
                  After that, sign in again with your password and new authenticator. This ends every earlier session,
                  including this one.
                </li>
              </ol>
            </>
          ) : (
            <div className="message info" role="status">
              Your code is on the device with the new authenticator.
            </div>
          )}
          <p>{BLOCKED_NOTE}</p>
          <SignOutButton />
        </AuthCard>
      );
    case 'completed':
      return (
        <AuthCard title="Reset complete">
          <RecoverySteps status={recovery.status} />
          <div className="message success" role="status">
            Identity confirmed. Earlier sessions ended.
          </div>
          <p>Sign in again with your password and new authenticator.</p>
          <p className="hint">
            If sign-in still fails, ask your Super Admin to remove old authenticators.
          </p>
          <PushSignOutForm action={signOutAction}>
            <button type="submit" className="button">
              Sign in again
            </button>
          </PushSignOutForm>
        </AuthCard>
      );
  }
}
