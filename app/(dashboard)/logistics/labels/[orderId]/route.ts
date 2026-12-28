import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withSessionTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { LabelCropError } from "@/lib/logistics/label-crop";
import { labelDownloadKindSchema } from "@/lib/logistics/label-schemas";
import { loadOrderLabel, markLabelsPrinted, renderOrderItemSheet } from "@/lib/logistics/order-labels";
import { downloadShippingDocument } from "@/lib/supabase/storage";

export const dynamic = "force-dynamic";

const DISPATCHERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /logistics/labels/[orderId]?kind=cropped|original|item-sheet — session + logistics.dispatch + tenant RLS. */
export async function GET(request: Request, context: { params: Promise<{ orderId: string }> }): Promise<Response> {
  const guard = await guardRoute("logistics.dispatch", "order.label.download");
  if (!guard.ok) return guard.response;
  const { orderId } = await context.params;
  if (!UUID.test(orderId)) return textResponse(400, "Invalid order");
  const kind = labelDownloadKindSchema.safeParse(new URL(request.url).searchParams.get("kind") ?? "cropped");
  if (!kind.success) return textResponse(400, "Invalid kind");

  try {
    const payload = await withSessionTenant(guard.session, async (tx) => {
      await requireRoleLocked(tx, DISPATCHERS);
      if (kind.data === "item-sheet") {
        const pdf = await renderOrderItemSheet(tx, guard.session.tenantId, orderId, null);
        await markLabelsPrinted(tx, [orderId], guard.session.userId);
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderLabelPrinted,
          entityType: "order",
          entityId: orderId,
          summary: "Item sheet printed",
          metadata: { kind: "item-sheet" },
        });
        return { pdf, name: `item-sheet-${orderId}.pdf` };
      }
      const label = await loadOrderLabel(tx, orderId);
      if (!label) return null;
      const path = kind.data === "original" ? label.original_path : label.cropped_path;
      const pdf = await downloadShippingDocument(guard.session.tenantId, path);
      if (!pdf) return "unavailable" as const;
      if (kind.data === "cropped") {
        await markLabelsPrinted(tx, [orderId], guard.session.userId);
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderLabelPrinted,
          entityType: "order",
          entityId: orderId,
          summary: "Shipping label printed",
          metadata: { kind: "cropped" },
        });
      } else {
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderLabelPrinted,
          entityType: "order",
          entityId: orderId,
          summary: "Original shipping label opened",
          metadata: { kind: "original" },
        });
      }
      return { pdf, name: `${kind.data}-${orderId}.pdf` };
    });
    if (payload === null) return textResponse(404, "Not found");
    if (payload === "unavailable") return textResponse(503, "Label unavailable");
    return binaryResponse(payload.pdf, "application/pdf", payload.name, "inline", { "cache-control": "private, no-store" });
  } catch (err) {
    if (err instanceof LabelCropError) return textResponse(400, err.code);
    const code = typeof err === "object" && err && "code" in err ? String((err as { code: unknown }).code) : "";
    if (code === "42501") return textResponse(403, "Forbidden");
    if (code === "OM002") return textResponse(404, "Not found");
    console.error("[logistics/labels] download failed", err);
    return new Response("Service unavailable", { status: 503, headers: NO_STORE });
  }
}
