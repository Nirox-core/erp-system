"use server";

import { getAiConversation, getAiStatus, listAiConversations } from "@/lib/ai/queries";
import type { AiStatus, ConversationDetail, ConversationListItem } from "@/lib/ai/dto";
import { conversationIdSchema } from "@/lib/ai/schemas";
import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import type { ActionResultWith } from "@/lib/db/errors";
import { invalid } from "@/lib/procurement/action-helpers";

/**
 * Reads for the Copilot drawer, which lives in the shell and loads only when it is opened. Same session and
 * RBAC guard as the writes; RLS returns the caller's own conversations only. Nothing changes, nothing is charged.
 */
export async function loadCopilotAction(): Promise<ActionResultWith<{ status: AiStatus; conversations: ConversationListItem[] }>> {
  const guard = await guardTenantAction("ai.copilot", "ai.copilot.open");
  if (!guard.ok) return guard.failure;
  try {
    const [status, conversations] = await Promise.all([getAiStatus(), listAiConversations()]);
    return { ok: true, data: { status, conversations } };
  } catch (err) {
    return toActionFailure(err, "ai.copilot.open");
  }
}

export async function loadConversationAction(input: { conversationId: string }): Promise<ActionResultWith<ConversationDetail>> {
  const guard = await guardTenantAction("ai.copilot", "ai.conversation.open");
  if (!guard.ok) return guard.failure;
  const parsed = conversationIdSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  try {
    const conversation = await getAiConversation(parsed.data.conversationId);
    return conversation ? { ok: true, data: conversation } : { ok: false, error: "not_found" };
  } catch (err) {
    return toActionFailure(err, "ai.conversation.open");
  }
}
