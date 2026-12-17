import { ZodError } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { guardTenantAction } from "@/lib/auth/guards";
import { CATALOG_EXPORT_ROW_CAP, CatalogForbiddenError, exportStockLevelsCsv } from "@/lib/catalog/queries";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/**
 * GET /inventory/export?q=&warehouseId=&lowStockOnly=
 * Per-warehouse availability CSV (no cost fields for any role). export.csv logged in the same
 * transaction as the read.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("inventory.export", "/inventory/export");
  if (!guard.ok) {
    const status = guard.failure.error === "session_invalid" ? 401 : 403;
    return new Response(status === 401 ? "Unauthorized" : "Forbidden", { status, headers: NO_STORE });
  }
  const params = Object.fromEntries(new URL(request.url).searchParams.entries());
  try {
    const result = await exportStockLevelsCsv(params);
    return new Response(result.csv, {
      headers: {
        ...NO_STORE,
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${result.truncated ? "stock-levels-truncated" : "stock-levels"}.csv"`,
        "x-audit-action": AUDIT_ACTIONS.exportCsv,
        "x-export-row-count": String(result.rowCount),
        "x-export-row-cap": String(CATALOG_EXPORT_ROW_CAP),
        "x-export-truncated": result.truncated ? "true" : "false",
      },
    });
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return new Response("Forbidden", { status: 403, headers: NO_STORE });
    if (err instanceof ZodError) return new Response("Invalid filters", { status: 400, headers: NO_STORE });
    console.error("[inventory/export] export failed", err);
    throw err;
  }
}
