import { z } from "zod";

import { withSessionTenant } from "@/lib/db/pool";
import { loadTenantTimeZone, loadUpiPayee } from "@/lib/documents/queries";
import { documentFileName, invoiceDocument, renderDocument } from "@/lib/documents/render";
import { binaryResponse, guardRoute, logPdfDownload, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { loadInvoiceDetail } from "@/lib/orders/queries";
import { documentRenderSchema } from "@/lib/orders/schemas";
import { signMarketplaceDocumentUrl } from "@/lib/supabase/storage";
import { sql } from "drizzle-orm";

export const dynamic = "force-dynamic";

/**
 * Invoice / proforma / challan / POS receipt PDF. ERP documents are rendered from the locked
 * snapshot on the invoice row (buyer, seller, lines, tax, FX); marketplace documents redirect to
 * a 2-minute signed URL of the PDF fetched from the channel. Every download is action-logged. RLS limits sales_rep to own invoices.
 */
export async function GET(request: Request, ctx: { params: Promise<{ invoiceId: string }> }): Promise<Response> {
  const guard = await guardRoute("invoices.view", "invoices.pdf");
  if (!guard.ok) return guard.response;
  const { invoiceId } = await ctx.params;
  const id = z.guid().safeParse(invoiceId);
  const query = documentRenderSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!id.success || !query.success) return textResponse(400, "Bad request");
  const { session } = guard;

  const result = await withSessionTenant(session, async (tx) => {
    const stored = await tx.execute<{ source: string; pdf_storage_path: string | null; invoice_number: string }>(sql`
      select source, pdf_storage_path, invoice_number from public.invoices
      where id = ${id.data}::uuid and deleted_at is null
    `);
    const row = stored[0];
    if (!row) return null;
    if (row.source === "marketplace") {
      return { kind: "stored" as const, path: row.pdf_storage_path, number: row.invoice_number };
    }
    const invoice = await loadInvoiceDetail(tx, id.data);
    return invoice ? { kind: "render" as const, invoice, timeZone: await loadTenantTimeZone(tx), payee: await loadUpiPayee(tx) } : null;
  });
  if (!result) return textResponse(404, "Not found");

  if (result.kind === "stored") {
    if (!result.path) return textResponse(404, "The marketplace PDF has not been fetched yet");
    const url = await signMarketplaceDocumentUrl(session.tenantId, result.path, `${result.number}.pdf`);
    if (!url) return textResponse(502, "Document storage is unavailable");
    await logPdfDownload(session, { invoiceId: id.data, number: result.number, kind: "invoice", source: "marketplace", format: "pdf" });
    return new Response(null, { status: 302, headers: { ...NO_STORE, location: url } });
  }
  const model = invoiceDocument(result.invoice, result.timeZone, result.payee);
  const pdf = renderDocument(model, query.data.format);
  await logPdfDownload(session, { invoiceId: id.data, number: result.invoice.invoiceNumber, kind: "invoice", source: "erp", format: query.data.format });
  return binaryResponse(pdf, "application/pdf", documentFileName(model), "inline");
}
