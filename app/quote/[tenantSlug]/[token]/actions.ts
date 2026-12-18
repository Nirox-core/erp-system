"use server";

import type { z } from "zod";

import { respondToPublicQuote, type PublicQuoteResponse } from "@/lib/crm/public-quote";
import { publicQuoteResponseSchema } from "@/lib/crm/schemas";

/**
 * Accept Quote / Request Changes from the public portal. No session: the link secret is the only
 * credential, and it is re-checked under a row lock in the database.
 */
export async function respondToQuoteAction(input: z.input<typeof publicQuoteResponseSchema>): Promise<PublicQuoteResponse> {
  const parsed = publicQuoteResponseSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, reason: "invalid", field: String(parsed.error.issues[0]?.path[0] ?? "name") };
  }
  const v = parsed.data;
  return respondToPublicQuote({ slug: v.tenantSlug, token: v.token, action: v.action, name: v.name, message: v.message });
}
