"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { extractBill } from "@/lib/ai/bill-ocr";
import { sniffBill } from "@/lib/ai/bill-file";
import { askCopilot } from "@/lib/ai/copilot";
import { generateDigest } from "@/lib/ai/digests";
import type { BillDraftDto, CopilotAnswer, DigestResult, ForecastDraftPoResult, ForecastResult, ListingDraftDto } from "@/lib/ai/dto";
import { createForecastDraftPo, createForecastRun } from "@/lib/ai/forecast";
import { optimizeListing } from "@/lib/ai/listing";
import {
  BILL_MAX_BYTES, billUploadSchema, conversationIdSchema, copilotAskSchema, digestSchema, forecastDraftPoSchema, forecastSchema, listingOptimizeSchema,
} from "@/lib/ai/schemas";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import type { Permission } from "@/lib/auth/rbac";
import type { TenantSession } from "@/lib/auth/server";
import { withSessionTenant } from "@/lib/db/pool";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { invalid, phase8Failure } from "@/lib/procurement/action-helpers";

/**
 * Phase 9 actions: guard (session + RBAC) -> Zod -> service. Credits, view access and roles are checked again
 * in Postgres. Provider calls run outside database transactions. Questions, listing drafts and bill reads are
 * recorded in ai_usage_logs, the high-volume log AGENTS.md assigns to them; digests, forecasts, purchase
 * orders and deletions also write audit_logs.
 */
async function aiAction<S extends z.ZodTypeAny, T>(
  permission: Permission, target: string, schema: S, input: unknown, run: (session: TenantSession, v: z.output<S>) => Promise<T>, paths: string[] = []
): Promise<ActionResultWith<T>> {
  const guard = await guardTenantAction(permission, target);
  if (!guard.ok) return guard.failure;
  const parsed = schema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  try {
    const data = await run(guard.session, parsed.data as z.output<S>);
    for (const path of paths) revalidatePath(path);
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, target);
  }
}

/** One question, one credit. Answers come only from the analytics views the caller's role may read. */
export async function askCopilotAction(input: z.input<typeof copilotAskSchema>): Promise<ActionResultWith<CopilotAnswer>> {
  return aiAction("ai.copilot", "ai.copilot.ask", copilotAskSchema, input, (session, v) =>
    askCopilot(session, { question: v.question, conversationId: v.conversationId ?? null, requestKey: v.requestKey }));
}

export async function deleteAiConversationAction(input: z.input<typeof conversationIdSchema>): Promise<ActionResult> {
  const res = await aiAction("ai.copilot", "ai.conversation.delete", conversationIdSchema, input, (session, { conversationId }) =>
    withSessionTenant(session, async (tx) => {
      await tx.execute(sql`select app.rpc_ai_conversation_delete(${conversationId}::uuid)`);
      await logAction(tx, { action: AUDIT_ACTIONS.aiConversationDeleted, entityType: "ai_conversation", entityId: conversationId, summary: "Deleted a Copilot conversation" });
      return null;
    }));
  return res.ok ? { ok: true } : res;
}

/** Returns today's cached digest, or builds it. Findings always come back; see textIssue for missing AI wording. */
export async function generateAiDigestAction(input: z.input<typeof digestSchema> = {}): Promise<ActionResultWith<DigestResult>> {
  return aiAction("ai.insights", "ai.digest.generate", digestSchema, input, generateDigest, ["/dashboard"]);
}

export async function runDemandForecastAction(input: z.input<typeof forecastSchema>): Promise<ActionResultWith<ForecastResult>> {
  return aiAction("ai.forecast", "ai.forecast.run", forecastSchema, input, createForecastRun);
}

/** Creates a draft purchase order from a forecast. It is never sent to the supplier from here. */
export async function createDraftPoFromForecastAction(input: z.input<typeof forecastDraftPoSchema>): Promise<ActionResultWith<ForecastDraftPoResult>> {
  return aiAction("procurement.manage", "ai.forecast.draft_po", forecastDraftPoSchema, input, createForecastDraftPo, ["/procurement"]);
}

/** Draft listing copy for review; nothing is saved or published. */
export async function optimizeCrossListingAction(input: z.input<typeof listingOptimizeSchema>): Promise<ActionResultWith<ListingDraftDto>> {
  return aiAction("listings.manage", "ai.listing.optimize", listingOptimizeSchema, input, optimizeListing);
}

/** FormData: file (PDF / PNG / JPEG / WebP, 5 MB), requestKey, supplierId (optional). The file is not stored. */
export async function extractSupplierBillAction(form: FormData): Promise<ActionResultWith<BillDraftDto>> {
  const guard = await guardTenantAction("procurement.manage", "ai.bill.extract");
  if (!guard.ok) return guard.failure;
  const parsed = billUploadSchema.safeParse({ supplierId: form.get("supplierId") || null, requestKey: form.get("requestKey") });
  if (!parsed.success) return invalid(parsed.error);
  const file = form.get("file");
  const refused = (reason: string): ActionResultWith<BillDraftDto> => ({ ok: false, error: "invalid_input", detail: "file", fieldErrors: { file: [reason] } });
  if (!(file instanceof File) || file.size === 0) return refused("empty");
  if (file.size > BILL_MAX_BYTES) return refused("too_large");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sniffed = sniffBill(bytes);
  if (!sniffed.ok) return refused(sniffed.reason);
  try {
    const data = await extractBill(guard.session, { bytes, mime: sniffed.mime, fileName: file.name.slice(0, 200), supplierId: parsed.data.supplierId, requestKey: parsed.data.requestKey });
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "ai.bill.extract");
  }
}
