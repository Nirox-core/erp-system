import { ZodError } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import {
  AUDIT_EXPORT_ROW_CAP,
  AuditLogForbiddenError,
  exportAuditLogsCsv,
  parseAuditFilters,
} from "@/lib/audit/query";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const source = Object.fromEntries(url.searchParams.entries());
  try {
    // exportAuditLogsCsv writes audit_log.exported in the same transaction as the read.
    const result = await exportAuditLogsCsv(parseAuditFilters(source));
    const filename = result.truncated ? "audit-log-truncated.csv" : "audit-log.csv";
    return new Response(result.csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "x-audit-action": AUDIT_ACTIONS.auditLogExported,
        "x-export-row-count": String(result.rowCount),
        "x-export-row-cap": String(AUDIT_EXPORT_ROW_CAP),
        "x-export-truncated": result.truncated ? "true" : "false",
      },
    });
  } catch (err) {
    if (err instanceof AuditLogForbiddenError) {
      return new Response("Forbidden", {
        status: 403,
        headers: { "x-content-type-options": "nosniff", "cache-control": "no-store" },
      });
    }
    if (err instanceof ZodError) {
      return new Response("Invalid filters", {
        status: 400,
        headers: { "x-content-type-options": "nosniff", "cache-control": "no-store" },
      });
    }
    console.error("[audit-log/export] export failed", err);
    throw err;
  }
}
