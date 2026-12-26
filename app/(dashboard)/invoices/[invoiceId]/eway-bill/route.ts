import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withSessionTenant } from "@/lib/db/pool";
import { loadEwayDocument, loadTenantCountry } from "@/lib/documents/queries";
import { guardRoute, NO_STORE, textResponse } from "@/lib/documents/route-helpers";
import { buildEwayBill, type EwayBlock, type EwayIssue } from "@/lib/tax/eway-bill";

export const dynamic = "force-dynamic";

/** Body of every refusal, so the drawer can point at the fields to complete. */
export type EwayBillError = { error: "india_only" | "not_found" | "incomplete" | EwayBlock; issues: EwayIssue[] };

const refuse = (status: 403 | 404 | 409 | 422, error: EwayBillError["error"], issues: EwayIssue[] = []): Response =>
  Response.json({ error, issues } satisfies EwayBillError, { status, headers: NO_STORE });

/**
 * NIC e-way bill JSON of one ERP invoice or challan above 50,000 INR. invoices.export = tenant_admin / operations_manager;
 * India only (the country comes from the tenant row). 422 lists every missing field instead of a file NIC would reject;
 * 409 means no e-way bill applies. The read and its eway_bill.exported action log share one transaction.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ invoiceId: string }> }): Promise<Response> {
  const guard = await guardRoute("invoices.export", "invoices.eway.export");
  if (!guard.ok) return guard.response;
  const id = z.guid().safeParse((await ctx.params).invoiceId);
  if (!id.success) return textResponse(400, "Bad request");

  const result = await withSessionTenant(guard.session, async (tx) => {
    if ((await loadTenantCountry(tx)) !== "IN") return refuse(403, "india_only");
    const doc = await loadEwayDocument(tx, id.data);
    if (!doc) return refuse(404, "not_found");
    const built = buildEwayBill(doc);
    if (!built.ok) return refuse(built.reason === "incomplete" ? 422 : 409, built.reason, built.issues);
    await logAction(tx, {
      action: AUDIT_ACTIONS.ewayBillExported,
      entityType: "invoice",
      entityId: id.data,
      summary: `E-way bill JSON of ${doc.number} downloaded`,
      metadata: { number: doc.number, version: built.payload.version, transport_mode: doc.transport.mode },
    });
    return { number: doc.number, body: JSON.stringify(built.payload) };
  });
  if (result instanceof Response) return result;

  const name = result.number.replace(/[^A-Za-z0-9._-]+/g, "_");
  return new Response(result.body, {
    headers: {
      ...NO_STORE,
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="eway-bill-${name}.json"`,
      "x-audit-action": AUDIT_ACTIONS.ewayBillExported,
    },
  });
}
