import { ZodError } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { guardFailureResponse, guardTenantAction } from "@/lib/auth/guards";
import { CATALOG_EXPORT_ROW_CAP, CatalogForbiddenError, exportProductsCsv } from "@/lib/catalog/queries";
import { searchFailureResponse } from "@/lib/search/errors";
import { rawParams } from "@/lib/search/state";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/**
 * GET /catalog/export with the filters and rules of the list (lib/search)
 * Formula-safe CSV. cost_price / margin_pct columns exist only for roles with catalog.view_cost
 * (decided from the DB-derived role inside the export transaction). export.csv is logged in the
 * same transaction as the read.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("catalog.export", "/catalog/export");
  if (!guard.ok) return guardFailureResponse(guard.failure, NO_STORE);
  const params = rawParams(new URL(request.url).searchParams);
  try {
    const result = await exportProductsCsv(params);
    return new Response(result.csv, {
      headers: {
        ...NO_STORE,
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${result.truncated ? "catalog-truncated" : "catalog"}.csv"`,
        "x-audit-action": AUDIT_ACTIONS.exportCsv,
        "x-export-row-count": String(result.rowCount),
        "x-export-row-cap": String(CATALOG_EXPORT_ROW_CAP),
        "x-export-truncated": result.truncated ? "true" : "false",
      },
    });
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return new Response("Forbidden", { status: 403, headers: NO_STORE });
    const refused = searchFailureResponse(err, NO_STORE);
    if (refused) return refused;
    if (err instanceof ZodError) return new Response("Invalid filters", { status: 400, headers: NO_STORE });
    console.error("[catalog/export] export failed", err);
    throw err;
  }
}
