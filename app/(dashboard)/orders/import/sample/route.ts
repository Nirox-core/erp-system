import { sql } from "drizzle-orm";

import { csvCell } from "@/lib/audit/csv";
import { guardFailureResponse, guardTenantAction } from "@/lib/auth/guards";
import { withSessionTenant } from "@/lib/db/pool";
import { isOrderImportPreset, ORDER_IMPORT_SAMPLE_HEADERS, sampleOrderImportRows } from "@/lib/orders/csv-import";
import { tenantBaseCurrency } from "@/lib/orders/pricing";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/** GET /orders/import/sample?preset=generic|flipkart|amazon — example file for the order upload (orders.manage). Invented data only. */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("orders.manage", "/orders/import/sample");
  if (!guard.ok) return guardFailureResponse(guard.failure, NO_STORE);
  const preset = new URL(request.url).searchParams.get("preset") ?? "generic";
  if (!isOrderImportPreset(preset)) return new Response("Unknown preset", { status: 400, headers: NO_STORE });
  const { today, currency } = await withSessionTenant(guard.session, async (tx) => {
    const rows = await tx.execute<{ today: string }>(sql`select app.tenant_today(app.current_tenant_id())::text as today`);
    if (!rows[0]) throw new Error("tenant_today returned no row");
    return { today: rows[0].today, currency: await tenantBaseCurrency(tx) };
  });
  const lines = [ORDER_IMPORT_SAMPLE_HEADERS[preset], ...sampleOrderImportRows(preset, today, currency)].map((row) => row.map(csvCell).join(","));
  // UTF-8 BOM so spreadsheet apps open non-ASCII names correctly; the importer strips it.
  return new Response("\uFEFF" + lines.join("\r\n") + "\r\n", {
    headers: { ...NO_STORE, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="orders-${preset}-sample.csv"` },
  });
}
