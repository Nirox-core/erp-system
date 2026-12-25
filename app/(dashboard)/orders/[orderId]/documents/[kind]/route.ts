import { sql } from "drizzle-orm";
import { z } from "zod";

import { withSessionTenant } from "@/lib/db/pool";
import { loadSellerHeader } from "@/lib/documents/queries";
import { documentFileName, packingSlipDocument, picklistDocument, renderDocument } from "@/lib/documents/render";
import { binaryResponse, guardRoute, logDocumentOpened, textResponse } from "@/lib/documents/route-helpers";
import { loadOrderDetail } from "@/lib/orders/queries";
import { documentRenderSchema, orderDocumentSchema } from "@/lib/orders/schemas";

export const dynamic = "force-dynamic";

/**
 * Warehouse documents (pick list / packing slip) for one order. No prices are printed, so
 * warehouse_staff (orders.documents) can print them; money is also stripped from the DTO itself.
 */
export async function GET(request: Request, ctx: { params: Promise<{ orderId: string; kind: string }> }): Promise<Response> {
  const guard = await guardRoute("orders.documents", "orders.documents");
  if (!guard.ok) return guard.response;
  const params = await ctx.params;
  const id = z.guid().safeParse(params.orderId);
  const kind = orderDocumentSchema.safeParse({ kind: params.kind });
  const query = documentRenderSchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!id.success || !kind.success || !query.success) return textResponse(400, "Bad request");
  const { session } = guard;

  const data = await withSessionTenant(session, async (tx) => {
    // Documents never need money: force the no-money projection regardless of role.
    const order = await loadOrderDetail(tx, id.data, { role: session.role, canViewMoney: false });
    if (!order) return null;
    const seller = await loadSellerHeader(tx, order.warehouseId);
    const binRows = await tx.execute<{ product_id: string; code: string }>(sql`
      select s.product_id, b.code from public.warehouse_product_settings s
      join public.warehouse_bins b on b.tenant_id = s.tenant_id and b.id = s.bin_id
      where s.warehouse_id = ${order.warehouseId}::uuid
    `);
    return { order, seller, bins: new Map(binRows.map((r) => [r.product_id, r.code])) };
  });
  if (!data) return textResponse(404, "Not found");

  const model =
    kind.data.kind === "picklist" ? picklistDocument(data.order, data.seller, data.bins) : packingSlipDocument(data.order, data.seller);
  const pdf = renderDocument(model, query.data.format);
  await logDocumentOpened(session, kind.data.kind === "picklist" ? "picklist" : "packing_slip", { id: id.data, reference: data.order.orderNumber ?? id.data });
  return binaryResponse(pdf, "application/pdf", documentFileName(model), "inline");
}
