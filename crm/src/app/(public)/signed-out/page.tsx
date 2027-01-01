import type { Metadata } from 'next';
import Link from 'next/link';
import { AuthCard } from '@/components/AuthCard';

export const metadata: Metadata = { title: 'Signed out' };

export default async function SignedOutPage({
  searchParams,
}: {
  searchParams: Promise<{ scope?: string; provider?: string }>;
}) {
  const { scope, provider } = await searchParams;
  const global = scope === 'global';
  const providerFailed = global && provider === 'failed';
  const localFailed = !global && provider === 'failed';
  if (localFailed) {
    return (
      <AuthCard title="Sign-out not confirmed">
        <div className="message error" role="alert">
          <strong>Error: </strong>Sign-out was not confirmed. This browser may still be
          signed in.
          <ul className="mb-0">
            <li>Go back and use “Sign out” again, or</li>
            <li>close every window of this browser, especially on a shared computer.</li>
          </ul>
        </div>
        <Link className="button secondary" href="/app">
          Back to Home
        </Link>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Signed out">
      {providerFailed ? (
        <div className="message error" role="alert">
          <strong>Error: </strong>CRM access is closed on all your devices. Sign-out on your other
          devices was not confirmed.
          <ul className="mb-0">
            <li>Sign in again and use “Sign out of all devices” again, or</li>
            <li>contact a Super Admin.</li>
          </ul>
        </div>
      ) : (
        <div className="message success" role="status">
          {global
            ? 'Signed out on every device.'
            : 'Signed out on this device.'}
        </div>
      )}
      {global ? (
        <p>
          Other devices lose CRM access and must sign in again.
        </p>
      ) : null}
      <p>If you use a shared computer, close the browser window as well.</p>
      <Link className="button secondary" href="/sign-in">
        Sign in again
      </Link>
    </AuthCard>
  );
}
