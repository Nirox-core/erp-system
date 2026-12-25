import { z } from "zod";

import { withSessionTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, logDocumentOpened, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { renderPackingSlip, renderShippingLabel } from "@/lib/logistics/label";
import { loadShipmentDocument } from "@/lib/logistics/queries";
import { signShippingDocumentUrl } from "@/lib/supabase/storage";

export const dynamic = "force-dynamic";

const paramsSchema = z.object({ shipmentId: z.guid(), document: z.enum(["label", "packing-slip"]) });

/**
 * GET /logistics/shipments/{id}/label        carrier label: redirect to a 120 s signed URL
 *                                            (local transport labels are rendered here)
 * GET /logistics/shipments/{id}/packing-slip carton-by-carton packing slip
 * Both print the buyer's address, so only dispatch roles may open them.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ shipmentId: string; document: string }> }): Promise<Response> {
  const guard = await guardRoute("logistics.dispatch", "logistics.documents");
  if (!guard.ok) return guard.response;
  const params = paramsSchema.safeParse(await ctx.params);
  if (!params.success) return textResponse(404, "Not found");
  const { session } = guard;
  const { shipmentId, document } = params.data;
  const doc = await withSessionTenant(session, (tx) => loadShipmentDocument(tx, shipmentId));
  if (!doc) return textResponse(404, "Not found");
  const name = doc.shipment.awb ?? shipmentId;

  const opened = { id: shipmentId, reference: name };

  if (document === "packing-slip") {
    const pdf = renderPackingSlip(doc.packing);
    await logDocumentOpened(session, "shipment_packing_slip", opened);
    return binaryResponse(pdf, "application/pdf", `packing-${name}.pdf`, "inline");
  }
  if (doc.labelPath) {
    const url = await signShippingDocumentUrl(session.tenantId, doc.labelPath);
    if (!url) return textResponse(503, "Label storage is unavailable");
    await logDocumentOpened(session, "shipping_label", opened);
    return new Response(null, { status: 302, headers: { ...NO_STORE, location: url } });
  }
  if (doc.route === "manual" && doc.shipment.awb) {
    const pdf = renderShippingLabel(doc.shipment, { sandbox: false });
    await logDocumentOpened(session, "shipping_label", opened);
    return binaryResponse(pdf, "application/pdf", `label-${name}.pdf`, "inline");
  }
  return textResponse(409, "Label is not ready yet");
}
