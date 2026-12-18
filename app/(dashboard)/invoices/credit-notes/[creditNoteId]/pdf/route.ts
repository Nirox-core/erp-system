import { sql } from "drizzle-orm";
import { z } from "zod";

import { withVerifiedTenant } from "@/lib/db/pool";
import { loadCreditNoteLines, loadTenantTimeZone } from "@/lib/documents/queries";
import { creditNoteDocument, documentFileName, renderDocument } from "@/lib/documents/render";
import { binaryResponse, guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { listCreditNotes, loadInvoiceDetail } from "@/lib/orders/queries";
import { documentRenderSchema } from "@/lib/orders/schemas";
import { signMarketplaceDocumentUrl } from "@/lib/supabase/storage";

export const dynamic = "force-dynamic";

/** Credit note PDF (ERP: rendered; marketplace: signed URL). Credit notes are admin / ops / viewer only (RLS). */
export async function GET(request: Request, ctx: { params: Promise<{ creditNoteId: string }> }): Promise<Response> {
  const guard = await guardRoute("invoices.view", "invoices.credit_note.pdf");
  if (!guard.ok) return guard.response;
  const { creditNoteId } = await ctx.params;
  const id = z.string().uuid().safeParse(creditNoteId);
  const query = documentRenderSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!id.success || !query.success) return textResponse(400, "Bad request");
  const { session } = guard;

  const result = await withVerifiedTenant(session.accessToken, session.tenantId, async (tx) => {
    const stored = await tx.execute<{ source: string; pdf_storage_path: string | null; credit_number: string }>(sql`
      select source, pdf_storage_path, credit_number from public.credit_notes where id = ${id.data}::uuid
    `);
    const row = stored[0];
    if (!row) return null;
    if (row.source === "marketplace") return { kind: "stored" as const, path: row.pdf_storage_path, number: row.credit_number };
    const data = await loadCreditNoteLines(tx, id.data);
    if (!data) return null;
    const invoice = await loadInvoiceDetail(tx, data.invoiceId);
    const note = (await listCreditNotes(tx, [sql`c.id = ${id.data}::uuid`], 1))[0];
    if (!invoice || !note) return null;
    return { kind: "render" as const, invoice, note, lines: data.lines, timeZone: await loadTenantTimeZone(tx) };
  });
  if (!result) return textResponse(404, "Not found");

  if (result.kind === "stored") {
    if (!result.path) return textResponse(404, "The marketplace PDF has not been fetched yet");
    const url = await signMarketplaceDocumentUrl(session.tenantId, result.path, `${result.number}.pdf`);
    if (!url) return textResponse(502, "Document storage is unavailable");
    return new Response(null, { status: 302, headers: { ...NO_STORE, location: url } });
  }
  const model = creditNoteDocument(result.invoice, result.note, result.lines, result.timeZone);
  return binaryResponse(renderDocument(model, query.data.format), "application/pdf", documentFileName(model), "inline");
}
