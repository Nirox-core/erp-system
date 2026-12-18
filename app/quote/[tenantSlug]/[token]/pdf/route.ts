import { loadPublicQuoteForPdf } from "@/lib/crm/public-quote";
import { quotationDocument } from "@/lib/crm/quote-document";
import { loadQuoteThumbnails } from "@/lib/crm/quote-images";
import { documentFileName, renderA4 } from "@/lib/documents/render";
import { binaryResponse } from "@/lib/documents/route-helpers";

export const dynamic = "force-dynamic";

/** The URL is the credential: never cached, never sent as a referrer, never indexed. */
const PUBLIC_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
} as const;

const plain = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...PUBLIC_HEADERS, ...extra, "content-type": "text/plain; charset=utf-8" } });

/** Buyer copy of the A4 quotation, gated by the link secret (hash lookup, expiry, revocation). */
export async function GET(_request: Request, ctx: { params: Promise<{ tenantSlug: string; token: string }> }): Promise<Response> {
  const { tenantSlug, token } = await ctx.params;
  const res = await loadPublicQuoteForPdf(tenantSlug, token);
  if (!res.ok) {
    return res.reason === "rate_limited" ? plain(429, "Too many requests", { "retry-after": "60" }) : plain(404, "Not found");
  }
  const { quote, server } = res;
  if (!("lines" in quote)) return plain(410, "This quotation has expired");
  const model = quotationDocument(quote, {
    timeZone: server.timeZone,
    images: await loadQuoteThumbnails(server.tenantId, server.images),
  });
  return binaryResponse(renderA4(model), "application/pdf", documentFileName(model), "inline", PUBLIC_HEADERS);
}
