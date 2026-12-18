import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withVerifiedTenant } from "@/lib/db/pool";
import { ExportTooLargeError, loadExportDocuments } from "@/lib/documents/queries";
import { guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { buildAccountingExport } from "@/lib/exports/accounting";
import { accountingExportSchema } from "@/lib/orders/schemas";

export const dynamic = "force-dynamic";

/**
 * Accounting CSV: GSTR-1 sections or the sales register (generic / Tally / Zoho / Xero /
 * QuickBooks). invoices.export = tenant_admin / operations_manager only. Range <= 366 days and
 * <= 5000 documents; the read and its export.csv action log share one transaction.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardRoute("invoices.export", "invoices.export.csv");
  if (!guard.ok) return guard.response;
  const parsed = accountingExportSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return textResponse(400, "Invalid export parameters");
  const v = parsed.data;
  const { session } = guard;

  try {
    const csv = await withVerifiedTenant(session.accessToken, session.tenantId, async (tx) => {
      const docs = await loadExportDocuments(tx, v.from, v.to);
      const body = buildAccountingExport(v.kind, v.format, docs);
      await logAction(tx, {
        action: AUDIT_ACTIONS.exportCsv,
        entityType: "invoice",
        summary: `Exported ${v.kind}${v.kind === "register" ? ` (${v.format})` : ""} ${v.from}..${v.to}`,
        status: "success",
        metadata: { kind: v.kind, format: v.format, from: v.from, to: v.to, documents: docs.length },
      });
      return body;
    });
    const filename = `${v.kind}${v.kind === "register" ? `-${v.format}` : ""}-${v.from}-${v.to}.csv`;
    return new Response(csv, {
      headers: {
        ...NO_STORE,
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "x-audit-action": AUDIT_ACTIONS.exportCsv,
      },
    });
  } catch (err) {
    if (err instanceof ExportTooLargeError) {
      return textResponse(413, `Too many documents in this range (limit ${err.limit}); narrow the dates`);
    }
    throw err;
  }
}
