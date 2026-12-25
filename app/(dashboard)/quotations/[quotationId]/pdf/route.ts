import { z } from "zod";

import { can } from "@/lib/auth/rbac";
import { buyerViewOfQuote } from "@/lib/crm/dto";
import { loadQuotation, loadQuoteDocumentContext } from "@/lib/crm/queries";
import { quotationDocument } from "@/lib/crm/quote-document";
import { loadQuoteThumbnails } from "@/lib/crm/quote-images";
import { withSessionTenant } from "@/lib/db/pool";
import { documentFileName, renderA4 } from "@/lib/documents/render";
import { binaryResponse, guardRoute, logDocumentOpened, textResponse } from "@/lib/documents/route-helpers";

export const dynamic = "force-dynamic";

/**
 * Staff copy of the A4 quotation, rendered from the same buyer DTO as the public PDF. RLS limits a
 * sales_rep to own / linked quotes. A quote still waiting for margin approval has no PDF for anyone
 * who cannot approve it: the file would otherwise be a way around the send block.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ quotationId: string }> }): Promise<Response> {
  const guard = await guardRoute("quotes.view", "quotes.pdf");
  if (!guard.ok) return guard.response;
  const id = z.guid().safeParse((await ctx.params).quotationId);
  if (!id.success) return textResponse(400, "Bad request");
  const { session } = guard;
  const loaded = await withSessionTenant(session, async (tx) => {
    const quote = await loadQuotation(tx, id.data, session.role);
    return quote && { quote, context: await loadQuoteDocumentContext(tx, quote) };
  });
  if (!loaded) return textResponse(404, "Not found");
  const { quote, context } = loaded;
  if (quote.requiresMarginApproval && !can(session.role, "quotes.approve_margin")) {
    return textResponse(409, "Margin approval is required before this quote can be shared");
  }
  const label = quote.status === "cancelled" ? "CANCELLED" : quote.sentAt ? undefined : "DRAFT";
  const model = quotationDocument(buyerViewOfQuote(quote, context.seller), {
    timeZone: context.timeZone,
    images: await loadQuoteThumbnails(session.tenantId, context.images),
    label,
  });
  const pdf = renderA4(model);
  await logDocumentOpened(session, "quotation", { id: id.data, reference: quote.quoteNumber });
  return binaryResponse(pdf, "application/pdf", documentFileName(model), "inline");
}
