import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withSessionTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { BulkPrintError, mergeBulkPrint } from "@/lib/logistics/label-batch";
import { bulkPrintSchema } from "@/lib/logistics/label-schemas";
import { loadOrderLabel, markLabelsPrinted, renderOrderItemSheet } from "@/lib/logistics/order-labels";
import { downloadShippingDocument } from "@/lib/supabase/storage";
import { sql } from "drizzle-orm";

export const dynamic = "force-dynamic";

const DISPATCHERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const;

/** POST /logistics/labels/bulk-print — up to 50 orderIds, mode labels_only | labels_and_sheets. */
export async function POST(request: Request): Promise<Response> {
  const guard = await guardRoute("logistics.dispatch", "order.label.bulk_print");
  if (!guard.ok) return guard.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return textResponse(400, "Invalid JSON");
  }
  const parsed = bulkPrintSchema.safeParse(body);
  if (!parsed.success) return textResponse(400, parsed.error.issues.some((i) => i.path[0] === "orderIds") ? "too_many" : "invalid_input");

  try {
    const result = await withSessionTenant(guard.session, async (tx) => {
      await requireRoleLocked(tx, DISPATCHERS);
      const ids = parsed.data.orderIds;
      const numbers = await tx.execute<{ id: string; number: string }>(sql`
        select o.id, coalesce(o.order_number, o.external_order_id, o.id::text) as number
        from public.orders o
        where o.tenant_id = app.current_tenant_id() and o.deleted_at is null
          and o.id in (select x::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) x)`);
      const byId = new Map(numbers.map((r) => [r.id, r.number]));
      const printable = [];
      for (const [index, orderId] of ids.entries()) {
        const orderNumber = byId.get(orderId) ?? orderId;
        const label = await loadOrderLabel(tx, orderId);
        const croppedPdf = label ? await downloadShippingDocument(guard.session.tenantId, label.cropped_path) : null;
        const itemSheetPdf =
          parsed.data.mode === "labels_and_sheets" && croppedPdf
            ? await renderOrderItemSheet(tx, guard.session.tenantId, orderId, `${index + 1} of ${ids.length}`)
            : null;
        printable.push({ orderId, orderNumber, croppedPdf, itemSheetPdf });
      }
      const merged = await mergeBulkPrint(printable, parsed.data.mode);
      await markLabelsPrinted(tx, merged.printedIds, guard.session.userId);
      await logAction(tx, {
        action: AUDIT_ACTIONS.orderLabelBulkPrinted,
        entityType: "order",
        entityId: merged.printedIds[0] ?? null,
        summary: `Bulk printed ${merged.printedIds.length} labels`,
        metadata: { mode: parsed.data.mode, printed: merged.printedIds.length, skipped: merged.skipped.length },
      });
      return merged;
    });
    return binaryResponse(result.pdf, "application/pdf", "packing-labels.pdf", "inline", {
      "cache-control": "private, no-store",
      "x-skipped-orders": result.skipped.map((s) => s.orderId).join(","),
    });
  } catch (err) {
    if (err instanceof BulkPrintError) return textResponse(err.code === "too_many" ? 400 : 409, err.code);
    const code = typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : "";
    if (code === "42501") return textResponse(403, "Forbidden");
    console.error("[logistics/labels/bulk-print] failed", err);
    return new Response("Service unavailable", { status: 503, headers: NO_STORE });
  }
}
