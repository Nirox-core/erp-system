import { sql } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withVerifiedTenant } from "@/lib/db/pool";
import { loadCreditNoteLines, loadZipCandidates, loadTenantTimeZone } from "@/lib/documents/queries";
import { creditNoteDocument, documentFileName, invoiceDocument, renderA4 } from "@/lib/documents/render";
import { binaryResponse, guardRoute, textResponse } from "@/lib/documents/route-helpers";
import { buildZip, type ZipEntry } from "@/lib/exports/zip";
import { listCreditNotes, loadInvoiceDetail } from "@/lib/orders/queries";
import { PDF_ZIP_MAX, pdfZipSchema } from "@/lib/orders/schemas";
import { downloadMarketplaceDocument } from "@/lib/supabase/storage";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bulk PDF ZIP for a date range (ERP documents rendered, marketplace PDFs from private storage).
 * invoices.export only; at most PDF_ZIP_MAX documents (413 above that). The export.pdf_zip
 * action log is written in the same transaction that read the documents.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardRoute("invoices.export", "invoices.export.pdf_zip");
  if (!guard.ok) return guard.response;
  const parsed = pdfZipSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return textResponse(400, "Invalid export parameters");
  const v = parsed.data;
  const { session } = guard;

  const result = await withVerifiedTenant(session.accessToken, session.tenantId, async (tx) => {
    const candidates = await loadZipCandidates(tx, v.from, v.to, v.source, PDF_ZIP_MAX);
    if (candidates.length > PDF_ZIP_MAX) return { tooLarge: true as const };
    const entries: ZipEntry[] = [];
    const missing: string[] = [];
    const timeZone = await loadTenantTimeZone(tx);
    for (const c of candidates) {
      const modified = new Date(c.issuedAt);
      if (c.source === "marketplace") {
        const bytes = c.storagePath ? await downloadMarketplaceDocument(session.tenantId, c.storagePath) : null;
        if (bytes) entries.push({ name: `${c.kind}-${c.number}.pdf`, data: bytes, modified });
        else missing.push(c.number);
        continue;
      }
      if (c.kind === "invoice") {
        const inv = await loadInvoiceDetail(tx, c.id);
        if (!inv) continue;
        const model = invoiceDocument(inv, timeZone);
        entries.push({ name: documentFileName(model), data: renderA4(model), modified });
      } else {
        const data = await loadCreditNoteLines(tx, c.id);
        const inv = data ? await loadInvoiceDetail(tx, data.invoiceId) : null;
        const note = (await listCreditNotes(tx, [sql`c.id = ${c.id}::uuid`], 1))[0];
        if (!data || !inv || !note) continue;
        const model = creditNoteDocument(inv, note, data.lines, timeZone);
        entries.push({ name: documentFileName(model), data: renderA4(model), modified });
      }
    }
    if (missing.length) {
      entries.push({
        name: "MISSING.txt",
        data: new TextEncoder().encode(`Marketplace PDFs not fetched yet:\r\n${missing.join("\r\n")}\r\n`),
      });
    }
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportPdfZip,
      entityType: "invoice",
      summary: `Exported ${entries.length - (missing.length ? 1 : 0)} PDFs ${v.from}..${v.to}`,
      status: "success",
      metadata: { from: v.from, to: v.to, source: v.source, documents: candidates.length, missing: missing.length },
    });
    return { tooLarge: false as const, zip: buildZip(entries) };
  }).catch((err: unknown) => {
    // Size cap inside buildZip (the audit row rolls back with the transaction).
    if (err instanceof RangeError) return { tooLarge: true as const };
    throw err;
  });

  if (result.tooLarge) {
    return textResponse(413, `Export too large (limit ${PDF_ZIP_MAX} documents); narrow the dates`);
  }
  return binaryResponse(result.zip, "application/zip", `documents-${v.from}-${v.to}.zip`, "attachment", {
    "x-audit-action": AUDIT_ACTIONS.exportPdfZip,
  });
}
