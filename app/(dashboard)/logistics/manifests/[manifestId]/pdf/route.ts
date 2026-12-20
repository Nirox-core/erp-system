import { z } from "zod";

import { withVerifiedTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { renderManifest } from "@/lib/logistics/label";
import { loadManifestDocument } from "@/lib/logistics/queries";
import { signShippingDocumentUrl } from "@/lib/supabase/storage";

export const dynamic = "force-dynamic";

/** Handover manifest: the stored PDF (120 s signed URL), else rendered from the current shipments. */
export async function GET(_request: Request, ctx: { params: Promise<{ manifestId: string }> }): Promise<Response> {
  const guard = await guardRoute("logistics.dispatch", "logistics.documents");
  if (!guard.ok) return guard.response;
  const id = z.string().uuid().safeParse((await ctx.params).manifestId);
  if (!id.success) return textResponse(404, "Not found");
  const { session } = guard;
  const doc = await withVerifiedTenant(session.accessToken, session.tenantId, (tx) => loadManifestDocument(tx, id.data));
  if (!doc) return textResponse(404, "Not found");
  const url = doc.storagePath ? await signShippingDocumentUrl(session.tenantId, doc.storagePath) : null;
  if (url) return new Response(null, { status: 302, headers: { ...NO_STORE, location: url } });
  return binaryResponse(renderManifest(doc.manifest), "application/pdf", `${doc.manifest.manifestNumber}.pdf`, "inline");
}
