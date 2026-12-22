"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { billingAdapterFor, BillingNotConfiguredError } from "@/adapters/billing";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import { withTenant } from "@/lib/db";
import type { ActionResult } from "@/lib/db/errors";
import { getPlanPrice } from "@/lib/tenant/queries";

const changePlanSchema = z.object({ planCode: z.string().regex(/^[a-z0-9_]{2,40}$/) });

/**
 * Plan change: the BillingAdapter (Razorpay for IN/INR, Stripe elsewhere; Sandbox in Phase 2)
 * confirms the subscription, then `app.rpc_change_plan` applies it (admin-only, internal plans
 * rejected, lower tier_rank refused with OM019, lateral moves must fit usage) and
 * `billing.plan_changed` is logged in the same tx.
 * The price is read on the server — the client only sends a plan code.
 */
export async function changePlanAction(input: { planCode: string }): Promise<ActionResult> {
  const guard = await guardTenantAction("billing.manage", "billing.change_plan");
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  const parsed = changePlanSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  const { planCode } = parsed.data;

  const price = await getPlanPrice(planCode);
  if (!price || !price.currency) return { ok: false, error: "not_found" };
  // Self-service downgrades are blocked (OM019 in app.rpc_change_plan); refuse before the provider call.
  if (price.isDowngrade) return { ok: false, error: "plan_downgrade_blocked" };

  const adapter = billingAdapterFor(price.countryCode, price.currency);
  if (!adapter.supportsCurrency(price.currency)) return { ok: false, error: "invalid_input" };

  let confirmation;
  try {
    const period = new Date().toISOString().slice(0, 7);
    confirmation = await adapter.createOrUpdateSubscription({
      tenantId: session.tenantId,
      planCode,
      currency: price.currency,
      amountMinor: price.priceMinor,
      idempotencyKey: `${session.tenantId}:${planCode}:${period}`,
    });
  } catch (err) {
    if (err instanceof BillingNotConfiguredError) {
      console.error("[billing] live provider not configured", err.message);
      return { ok: false, error: "billing_not_configured" };
    }
    throw err;
  }

  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{
        old_plan: string;
        new_plan: string;
        old_status: string;
        new_status: string;
        provider: string;
      }>(// Simulated subscriptions are recorded as provider 'sandbox' (the DB only accepts that from a
        // tenant session, and only for Sandbox Mode workspaces). Live activation is webhook-only.
        sql`select * from app.rpc_change_plan(${planCode}, ${confirmation.mode === "sandbox" ? "sandbox" : confirmation.provider}, ${confirmation.externalRef})`);
      const row = rows[0];
      await logAction(tx, {
        action: AUDIT_ACTIONS.billingPlanChanged,
        entityType: "subscription",
        entityId: session.tenantId,
        summary: `Plan changed from ${row?.old_plan ?? "?"} to ${row?.new_plan ?? "?"}`,
        before: { plan: row?.old_plan ?? null, status: row?.old_status ?? null },
        after: {
          plan: row?.new_plan ?? null,
          status: row?.new_status ?? null,
          provider: confirmation.provider,
          mode: confirmation.mode,
          external_ref: confirmation.externalRef,
          amount_minor: price.priceMinor,
          currency: price.currency,
        },
      });
    });
  } catch (err) {
    return toActionFailure(err, "billing-change-plan");
  }
  revalidatePath("/settings/billing");
  revalidatePath("/", "layout");
  return { ok: true };
}
