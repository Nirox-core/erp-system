import { sql } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withSessionTenant } from "@/lib/db/pool";
import { loadCreditNoteLines, loadZipCandidates, loadTenantTimeZone, loadUpiPayee } from "@/lib/documents/queries";
import { creditNoteDocument, documentFileName, invoiceDocument, renderA4, type DocumentModel } from "@/lib/documents/render";
import { binaryResponse, guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { buildZip, type ZipEntry } from "@/lib/exports/zip";
import { invoiceExportFilter, listCreditNotes, loadInvoiceDetail } from "@/lib/orders/queries";
import { PDF_ZIP_MAX, pdfZipSchema } from "@/lib/orders/schemas";
import { searchFailureResponse } from "@/lib/search/errors";
import { rawParams } from "@/lib/search/state";
import { downloadMarketplaceDocument } from "@/lib/supabase/storage";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Bulk PDF ZIP for a date range (ERP documents rendered, marketplace PDFs from private storage).
 * invoices.export only; at most PDF_ZIP_MAX documents (413 above that). Reads
 * finish in one short transaction, files are fetched and rendered without one, and the export.pdf_zip
 * action log is committed before the response is sent.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardRoute("invoices.export", "invoices.export.pdf_zip");
  if (!guard.ok) return guard.response;
  const { searchParams } = new URL(request.url);
  // The list may name both sources, which is all of them here.
  const source = searchParams.getAll("source").join(",") || undefined;
  const parsed = pdfZipSchema.safeParse({ ...Object.fromEntries(searchParams), source: source?.includes(",") ? "all" : source });
  if (!parsed.success) return textResponse(400, "Invalid export parameters");
  const v = parsed.data;
  const { session } = guard;

  const readPlan = () => withSessionTenant(session, async (tx) => {
    const filter = await invoiceExportFilter(tx, session.role, rawParams(searchParams), ["issuedDate", "source"]);
    const candidates = await loadZipCandidates(tx, v.from, v.to, v.source, PDF_ZIP_MAX, filter?.where);
    if (candidates.length > PDF_ZIP_MAX) return null;
    const timeZone = await loadTenantTimeZone(tx);
    const payee = await loadUpiPayee(tx);
    const documents: ZipDocument[] = [];
    for (const c of candidates) {
      const modified = new Date(c.issuedAt);
      if (c.source === "marketplace") {
        documents.push({ kind: "stored", number: c.number, name: `${c.kind}-${c.number}.pdf`, path: c.storagePath, modified });
      } else if (c.kind === "invoice") {
        const inv = await loadInvoiceDetail(tx, c.id);
        if (inv) documents.push({ kind: "render", model: invoiceDocument(inv, timeZone, payee), modified });
      } else {
        const data = await loadCreditNoteLines(tx, c.id);
        const inv = data ? await loadInvoiceDetail(tx, data.invoiceId) : null;
        const note = (await listCreditNotes(tx, [sql`c.id = ${c.id}::uuid`], 1))[0];
        if (data && inv && note) documents.push({ kind: "render", model: creditNoteDocument(inv, note, data.lines, timeZone), modified });
      }
    }
    return { documents, candidates: candidates.length, filters: filter?.audit };
  });
  let plan: Awaited<ReturnType<typeof readPlan>>;
  try {
    plan = await readPlan();
  } catch (err) {
    const refused = searchFailureResponse(err, NO_STORE);
    if (refused) return refused;
    throw err;
  }
  if (!plan) return tooLarge();

  // No connection is held from here on: Storage downloads and PDF rendering can take many seconds.
  const entries: ZipEntry[] = [];
  const missing: string[] = [];
  for (const d of plan.documents) {
    if (d.kind === "render") {
      entries.push({ name: documentFileName(d.model), data: renderA4(d.model), modified: d.modified });
      continue;
    }
    const bytes = d.path ? await downloadMarketplaceDocument(session.tenantId, d.path) : null;
    if (bytes) entries.push({ name: d.name, data: bytes, modified: d.modified });
    else missing.push(d.number);
  }
  const exported = entries.length;
  if (missing.length) {
    entries.push({
      name: "MISSING.txt",
      data: new TextEncoder().encode(`Marketplace PDFs not fetched yet:\r\n${missing.join("\r\n")}\r\n`),
    });
  }
  let zip: Uint8Array;
  try {
    zip = buildZip(entries);
  } catch (err) {
    // Size cap inside buildZip: nothing is exported, so nothing is logged.
    if (err instanceof RangeError) return tooLarge();
    throw err;
  }

  // Before the file leaves: an export that cannot be logged is not served.
  await withSessionTenant(session, (tx) =>
    logAction(tx, {
      action: AUDIT_ACTIONS.exportPdfZip,
      entityType: "invoice",
      summary: `Exported ${exported} PDFs ${v.from}..${v.to}`,
      status: "success",
      metadata: { from: v.from, to: v.to, source: v.source, documents: plan.candidates, missing: missing.length, ...(plan.filters ? { filters: plan.filters } : {}) },
    })
  );
  return binaryResponse(zip, "application/zip", `documents-${v.from}-${v.to}.zip`, "attachment", {
    "x-audit-action": AUDIT_ACTIONS.exportPdfZip,
  });
}

type ZipDocument =
  | { kind: "render"; model: DocumentModel; modified: Date }
  | { kind: "stored"; number: string; name: string; path: string | null; modified: Date };

function tooLarge(): Response {
  return textResponse(413, `Export too large (limit ${PDF_ZIP_MAX} documents); narrow the dates`);
}
