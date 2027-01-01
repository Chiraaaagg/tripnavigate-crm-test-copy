import { hotelVoucherDownloadResponse } from '@/modules/customer-messages/server/voucher-file';

/**
 * A ready hotel voucher of this Deal (issues batch 6, contract 6.8 and 10.3):
 * authorize under the staff session (the Deal's Sales owner or its branch
 * Manager, switch "Sales sends hotel voucher" On), then 302 to a 60-second
 * signed Storage URL. 404 for every refusal. Every view is audited by the
 * database. Dynamic, never cached.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ id: string; evidenceId: string }> }): Promise<Response> {
  const { id, evidenceId } = await ctx.params;
  return hotelVoucherDownloadResponse(id, evidenceId);
}
