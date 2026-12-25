import { guardTenantAction } from "@/lib/auth/guards";
import { exportOrdersCsv, ORDER_EXPORT_ROW_CAP, OrdersForbiddenError } from "@/lib/orders/queries";
import { orderListFiltersSchema } from "@/lib/orders/schemas";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/** GET /orders/export with the filters of the Orders list. orders.export = tenant_admin / operations_manager. */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("orders.export", "/orders/export");
  if (!guard.ok) {
    const status = guard.failure.error === "session_invalid" ? 401 : 403;
    return new Response(status === 401 ? "Unauthorized" : "Forbidden", { status, headers: NO_STORE });
  }
  const params = Object.fromEntries([...new URL(request.url).searchParams].filter(([, value]) => value !== ""));
  const parsed = orderListFiltersSchema.safeParse(params);
  if (!parsed.success) return new Response("Invalid filters", { status: 400, headers: NO_STORE });
  try {
    const result = await exportOrdersCsv(parsed.data);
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
    console.error("[orders/export] export failed", err);
    throw err;
  }
}
