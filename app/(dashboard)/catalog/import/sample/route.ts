import { csvCell } from "@/lib/audit/csv";
import { guardTenantAction } from "@/lib/auth/guards";
import { CATALOG_IMPORT_HEADERS, sampleCatalogImportRows } from "@/lib/catalog/csv-import";
import { CatalogForbiddenError, listWarehouses } from "@/lib/catalog/queries";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/**
 * GET /catalog/import/sample — template for the bulk catalog / stock-in import (catalog.manage).
 * Static example rows only (no tenant catalog data); the warehouse code is the workspace's default
 * location (same choice app.rpc_catalog_import makes for a blank warehouse_code). Formula-safe cells.
 */
export async function GET(): Promise<Response> {
  const guard = await guardTenantAction("catalog.manage", "/catalog/import/sample");
  if (!guard.ok) {
    const status = guard.failure.error === "session_invalid" ? 401 : 403;
    return new Response(status === 401 ? "Unauthorized" : "Forbidden", { status, headers: NO_STORE });
  }
  let warehouseCode = "WH-01";
  try {
    const warehouses = await listWarehouses();
    const first = [...warehouses].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.code.localeCompare(b.code)
    )[0];
    if (first) warehouseCode = first.code;
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return new Response("Forbidden", { status: 403, headers: NO_STORE });
    console.error("[catalog/import/sample] warehouse lookup failed", err);
    throw err;
  }

  const lines = [CATALOG_IMPORT_HEADERS.join(",")];
  for (const row of sampleCatalogImportRows(warehouseCode)) {
    lines.push(CATALOG_IMPORT_HEADERS.map((h) => csvCell(row[h])).join(","));
  }
  // UTF-8 BOM so spreadsheet apps open non-ASCII names correctly; the importer strips it.
  const body = "\uFEFF" + lines.join("\r\n") + "\r\n";
  return new Response(body, {
    headers: {
      ...NO_STORE,
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="catalog-import-sample.csv"',
    },
  });
}
