import { claimProofDownloadResponse } from '@/modules/finance/server/claim-proof';

/**
 * Proof of a payment Sales reported (batch 4, BN3): authorize under the staff
 * session (Sales on the Deal, the branch Manager, Accounts of the company),
 * then 302 to a 60-second signed Storage URL. 404 for every refusal. Every
 * view is audited by the database. Dynamic, never cached.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return claimProofDownloadResponse(id);
}
