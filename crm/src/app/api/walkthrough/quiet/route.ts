import { quietRoute } from '@/modules/walkthrough/server/quiet';

/**
 * Staff walkthrough (plan 5.3): remembers "nothing to show" for this sign-in,
 * so the frame stops reading the walkthrough state. Stores one small cookie
 * holding no personal data; see src/modules/walkthrough/server/quiet.ts.
 * Never cached.
 */
export async function POST(request: Request): Promise<Response> {
  return quietRoute(request);
}
