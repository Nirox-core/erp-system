import { sql } from "drizzle-orm";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withSessionTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, textResponse } from "@/lib/documents/route-helpers";
import { loadSettlement, loadSettlementLines } from "@/lib/reconciliation/queries";
import { settlementCsv, SETTLEMENT_MAX_LINES } from "@/lib/reconciliation/settlement-csv";

export const dynamic = "force-dynamic";

/** Settlement lines as formula-safe CSV; the read and its export.csv action log share one transaction. */
export async function GET(_request: Request, { params }: { params: Promise<{ settlementId: string }> }): Promise<Response> {
  const guard = await guardRoute("reconciliation.view", "reconciliation.settlement.export");
  if (!guard.ok) return guard.response;
  const id = z.string().uuid().safeParse((await params).settlementId);
  if (!id.success) return textResponse(404, "Not found");
  const out = await withSessionTenant(guard.session, async (tx) => {
    const head = await loadSettlement(tx, id.data);
    if (!head) return null;
    const { rows } = await loadSettlementLines(tx, id.data, sql`limit ${SETTLEMENT_MAX_LINES}`);
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportCsv, entityType: "marketplace_settlement", entityId: head.id, summary: `Exported settlement ${head.settlementRef}`,
      metadata: { channel: head.channel, lines: rows.length },
    });
    return { name: `settlement-${head.channel}-${head.settlementRef}.csv`, csv: settlementCsv(head, rows) };
  });
  if (!out) return textResponse(404, "Not found");
  return binaryResponse(new TextEncoder().encode(out.csv), "text/csv; charset=utf-8", out.name, "attachment", { "x-audit-action": AUDIT_ACTIONS.exportCsv });
}
