import { guardFailureResponse, guardTenantAction } from "@/lib/auth/guards";
import { exportOrdersCsv, ORDER_EXPORT_ROW_CAP, OrdersForbiddenError } from "@/lib/orders/queries";
import { searchFailureResponse } from "@/lib/search/errors";
import { rawParams } from "@/lib/search/state";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/** GET /orders/export with the filters and rules of the Orders list (lib/search). orders.export = tenant_admin / operations_manager. */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("orders.export", "/orders/export");
  if (!guard.ok) return guardFailureResponse(guard.failure, NO_STORE);
  try {
    const result = await exportOrdersCsv(rawParams(new URL(request.url).searchParams));
    return new Response(result.csv, {
      headers: {
        ...NO_STORE,
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${result.truncated ? "orders-truncated" : "orders"}.csv"`,
        "x-export-row-count": String(result.rowCount),
        "x-export-row-cap": String(ORDER_EXPORT_ROW_CAP),
        "x-export-truncated": result.truncated ? "true" : "false",
      },
    });
  } catch (err) {
    if (err instanceof OrdersForbiddenError) return new Response("Forbidden", { status: 403, headers: NO_STORE });
    const refused = searchFailureResponse(err, NO_STORE);
    if (refused) return refused;
    console.error("[orders/export] export failed", err);
    throw err;
  }
}
