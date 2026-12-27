import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withSessionTenant } from "@/lib/db/pool";
import { ExportTooLargeError, loadExportDocuments, loadIssuedSeries, loadTenantCountry } from "@/lib/documents/queries";
import { guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { buildAccountingExport, GstCurrencyError, gstr1Docs } from "@/lib/exports/accounting";
import { exportKindsFor } from "@/lib/exports/kinds";
import { invoiceExportFilter } from "@/lib/orders/queries";
import { accountingExportSchema } from "@/lib/orders/schemas";
import { searchFailureResponse } from "@/lib/search/errors";
import { rawParams } from "@/lib/search/state";

export const dynamic = "force-dynamic";

/**
 * Accounting CSV: GSTR-1 sections or the sales register (generic / Tally / Zoho / Xero /
 * QuickBooks). invoices.export = tenant_admin / operations_manager only. Range <= 366 days and
 * <= 5000 documents; GSTR-1 only for workspaces in India (the country comes from the tenant row, never
 * the request); the read and its export.csv action log share one transaction. `x-documents-without-tax-lines` counts the
 * marketplace documents of the period that are missing from the file because the channel sent no usable tax lines.
 * The register also takes the filters and rules of the invoice list and then holds only the listed invoices (no credit notes).
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardRoute("invoices.export", "invoices.export.csv");
  if (!guard.ok) return guard.response;
  const { searchParams } = new URL(request.url);
  const parsed = accountingExportSchema.safeParse(Object.fromEntries(searchParams));
  if (!parsed.success) return textResponse(400, "Invalid export parameters");
  const v = parsed.data;
  const { session } = guard;

  try {
    const result = await withSessionTenant(session, async (tx) => {
      if (!exportKindsFor(await loadTenantCountry(tx)).includes(v.kind)) return "not_india" as const;
      const filter = await invoiceExportFilter(tx, session.role, rawParams(searchParams), ["issuedDate"]);
      // A GSTR-1 file of some invoices would be filed as if it were all of them.
      if (filter && v.kind !== "register") return "partial_return" as const;
      let body: string;
      let documents: number;
      let withoutTaxLines = 0;
      if (v.kind === "gstr1_docs") {
        const series = await loadIssuedSeries(tx, v.from, v.to);
        body = gstr1Docs(series);
        documents = series.reduce((sum, s) => sum + s.total, 0);
      } else {
        const docs = await loadExportDocuments(tx, v.from, v.to, filter?.where);
        body = buildAccountingExport(v.kind, v.format, docs);
        documents = docs.length;
        withoutTaxLines = docs.filter((d) => d.source === "marketplace" && d.lines.length === 0).length;
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.exportCsv,
        entityType: "invoice",
        summary: `Exported ${v.kind}${v.kind === "register" ? ` (${v.format})` : ""} ${v.from}..${v.to}`,
        status: "success",
        metadata: { kind: v.kind, format: v.format, from: v.from, to: v.to, documents, without_tax_lines: withoutTaxLines, ...(filter ? { filters: filter.audit } : {}) },
      });
      return { body, withoutTaxLines };
    });
    if (result === "partial_return") return textResponse(400, "GSTR-1 needs every invoice of the period; remove the filters");
    if (result === "not_india") return textResponse(403, "GSTR-1 exports are only available to workspaces in India");
    const filename = `${v.kind}${v.kind === "register" ? `-${v.format}` : ""}-${v.from}-${v.to}.csv`;
    return new Response(result.body, {
      headers: {
        ...NO_STORE,
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "x-audit-action": AUDIT_ACTIONS.exportCsv,
        "x-documents-without-tax-lines": String(result.withoutTaxLines),
      },
    });
  } catch (err) {
    const refused = searchFailureResponse(err, NO_STORE);
    if (refused) return refused;
    if (err instanceof ExportTooLargeError) {
      return textResponse(413, `Too many documents in this range (limit ${err.limit}); narrow the dates`);
    }
    if (err instanceof GstCurrencyError) {
      const response = textResponse(422, `${err.documentNumber} has no locked INR exchange rate, so GSTR-1 cannot be exported`);
      response.headers.set("x-document-number", encodeURIComponent(err.documentNumber));
      return response;
    }
    throw err;
  }
}
