import "server-only";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardFailureResponse, guardTenantAction } from "@/lib/auth/guards";
import type { TenantSession } from "@/lib/auth/server";
import type { Permission } from "@/lib/auth/rbac";
import { withSessionTenant } from "@/lib/db/pool";

export const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/** Route-handler guard: verified tenant session + RBAC permission, else 401 / 403 / 503 (denial audited by the guard). */
export async function guardRoute(
  permission: Permission,
  target: string
): Promise<{ ok: true; session: TenantSession } | { ok: false; response: Response }> {
  const guard = await guardTenantAction(permission, target);
  if (guard.ok) return guard;
  return { ok: false, response: guardFailureResponse(guard.failure, NO_STORE) };
}

/**
 * Action-log row for one invoice / credit note PDF. Written after the document is ready and before it is
 * handed over: a download that cannot be logged is not served.
 */
export async function logPdfDownload(
  session: TenantSession,
  document: { invoiceId: string; number: string; kind: "invoice" | "credit_note"; source: "erp" | "marketplace"; format: string }
): Promise<void> {
  await withSessionTenant(session, (tx) =>
    logAction(tx, {
      action: AUDIT_ACTIONS.invoicePdfDownloaded,
      entityType: "invoice",
      entityId: document.invoiceId,
      summary: `PDF of ${document.number} opened`,
      metadata: { document: document.kind, number: document.number, source: document.source, format: document.format },
    })
  );
}

const OPENED = {
  quotation: { entityType: "quotation", label: "Quotation" },
  picklist: { entityType: "order", label: "Pick list" },
  packing_slip: { entityType: "order", label: "Packing slip" },
  shipment_packing_slip: { entityType: "shipment", label: "Packing slip" },
  shipping_label: { entityType: "shipment", label: "Shipping label" },
  combined_pick_list: { entityType: "pick_list", label: "Pick list" },
  manifest: { entityType: "pickup_manifest", label: "Manifest" },
  debit_note: { entityType: "supplier_return", label: "Debit note" },
} as const;

/**
 * Action-log row for one opened document. Like logPdfDownload: written when the document is ready and before it is handed
 * over, so nothing is served that is not logged, and a refusal (404, 409, 503) is not logged as opened. `reference` is a
 * document number, never a name.
 */
export async function logDocumentOpened(session: TenantSession, kind: keyof typeof OPENED, document: { id: string; reference: string }): Promise<void> {
  const { entityType, label } = OPENED[kind];
  await withSessionTenant(session, (tx) =>
    logAction(tx, {
      action: AUDIT_ACTIONS.documentOpened,
      entityType,
      entityId: document.id,
      summary: `${label} ${document.reference} opened`,
      metadata: { document_type: kind === "shipment_packing_slip" ? "packing_slip" : kind, reference: document.reference },
    })
  );
}

export function textResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" } });
}

/** ASCII-only filename for Content-Disposition (no quotes / CR / LF reach the header). */
function dispositionName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "download";
}

export function binaryResponse(
  bytes: Uint8Array,
  contentType: string,
  filename: string,
  disposition: "inline" | "attachment",
  extra: Record<string, string> = {}
): Response {
  const body = new Uint8Array(bytes).buffer;
  return new Response(body, {
    headers: {
      ...NO_STORE,
      ...extra,
      "content-type": contentType,
      "content-length": String(bytes.length),
      "content-disposition": `${disposition}; filename="${dispositionName(filename)}"`,
    },
  });
}
