import { sql } from "drizzle-orm";
import { z } from "zod";

import { aiResultCsv } from "@/lib/ai/csv";
import type { AiResult } from "@/lib/ai/result";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { withSessionTenant } from "@/lib/db/pool";
import { binaryResponse, guardRoute, textResponse } from "@/lib/documents/route-helpers";

export const dynamic = "force-dynamic";

/**
 * Rows of one Copilot answer as formula-safe CSV. RLS returns only the caller's own messages, and only while
 * their role still has every view the answer used. The read and its export.csv action log share one transaction.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ messageId: string }> }): Promise<Response> {
  const guard = await guardRoute("ai.copilot", "ai.message.export");
  if (!guard.ok) return guard.response;
  const id = z.string().uuid().safeParse((await params).messageId);
  if (!id.success) return textResponse(404, "Not found");
  const csv = await withSessionTenant(guard.session, async (tx) => {
    const rows = await tx.execute<{ result: AiResult; views: string[] }>(sql`
      select m.result, m.views from public.ai_messages m join public.ai_conversations c on c.id = m.conversation_id and c.deleted_at is null
      where m.id = ${id.data}::uuid and m.role = 'assistant' and m.result is not null`);
    const row = rows[0];
    if (!row) return null;
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportCsv, entityType: "ai_message", entityId: id.data, summary: "Exported Copilot results",
      metadata: { rows: row.result.rows.length, views: row.views },
    });
    return aiResultCsv(row.result);
  });
  if (csv === null) return textResponse(404, "Not found");
  return binaryResponse(new TextEncoder().encode(csv), "text/csv; charset=utf-8", `copilot-${id.data.slice(0, 8)}.csv`, "attachment", { "x-audit-action": AUDIT_ACTIONS.exportCsv });
}
