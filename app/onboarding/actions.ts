"use server";

import { sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import {
  ACTIVE_TENANT_COOKIE,
  activeTenantCookieOptions,
  getServerSessionContext,
} from "@/lib/auth/server";
import { logAnonymousDenial, toActionFailure } from "@/lib/auth/guards";
import { enterTenantContext, withLoginTransaction } from "@/lib/db";
import type { ActionFailure } from "@/lib/db/errors";
import { onboardingSchema, type OnboardingInput } from "@/lib/onboarding/schema";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { z } from "zod";

async function requireSignedIn(target: string): Promise<{ accessToken: string } | ActionFailure> {
  const session = await getServerSessionContext();
  if (!session.userId || !session.accessToken) {
    await logAnonymousDenial(target, "unauthenticated");
    return { ok: false, error: "session_invalid" };
  }
  // Joining or creating a workspace is a personal account action, never a support one.
  if (session.impersonation || session.impersonationEnded) return { ok: false, error: "impersonation_restricted" };
  return { accessToken: session.accessToken };
}

/**
 * Creates the workspace through `app.rpc_onboard_tenant` (token-verified in Postgres), then,
 * in the same transaction, enters the new tenant's context and writes `tenant.onboarded`.
 */
export async function completeOnboardingAction(input: OnboardingInput): Promise<ActionFailure> {
  const auth = await requireSignedIn("/onboarding");
  if ("ok" in auth) return auth;

  const parsed = onboardingSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  const v = parsed.data;
  const payload = {
    idempotency_key: v.idempotencyKey,
    business_name: v.businessName,
    legal_name: v.legalName || null,
    country_code: v.countryCode,
    base_currency: v.baseCurrency,
    timezone: v.timezone,
    weight_unit: v.weightUnit,
    dimension_unit: v.dimensionUnit,
    tax: {
      regime: v.taxRegime,
      name: v.taxProfileName || null,
      tax_id: v.taxId || null,
      prices_include_tax: v.pricesIncludeTax,
    },
    location: {
      code: v.locationCode,
      name: v.locationName,
      is_retail_store: v.locationType === "store",
      address: { city: v.locationCity || undefined, postal_code: v.locationPostalCode || undefined },
    },
    channel_mode: v.channelMode,
  };

  let tenantId: string;
  try {
    tenantId = await withLoginTransaction(async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select app.rpc_onboard_tenant(${auth.accessToken}, ${JSON.stringify(payload)}::jsonb) as id`
      );
      const id = rows[0]?.id;
      if (!id) throw new Error("Onboarding RPC returned no tenant");
      await enterTenantContext(tx, auth.accessToken, id);
      await logAction(tx, {
        action: AUDIT_ACTIONS.tenantOnboarded,
        entityType: "tenant",
        entityId: id,
        summary: `Workspace created: ${v.businessName}`,
        after: {
          name: v.businessName,
          country_code: v.countryCode,
          base_currency: v.baseCurrency,
          timezone: v.timezone,
          units: `${v.weightUnit}/${v.dimensionUnit}`,
          tax_regime: v.taxRegime,
          first_location: v.locationCode,
          channel_mode: v.channelMode,
        },
      });
      return id;
    });
  } catch (err) {
    return toActionFailure(err, "onboarding");
  }

  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_TENANT_COOKIE, tenantId, activeTenantCookieOptions);
  redirect("/dashboard");
}

const acceptSchema = z.object({ invitationId: z.guid() });

export async function acceptInvitationAction(input: { invitationId: string }): Promise<ActionFailure> {
  const auth = await requireSignedIn("/onboarding#invitations");
  if ("ok" in auth) return auth;
  const parsed = acceptSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };

  let tenantId: string;
  try {
    tenantId = await withLoginTransaction(async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select app.rpc_accept_invitation(${auth.accessToken}, ${parsed.data.invitationId}::uuid) as id`
      );
      const id = rows[0]?.id;
      if (!id) throw new Error("Invitation RPC returned no tenant");
      await enterTenantContext(tx, auth.accessToken, id);
      await logAction(tx, {
        action: AUDIT_ACTIONS.memberInvitationAccepted,
        entityType: "tenant_invitation",
        entityId: parsed.data.invitationId,
        summary: "Invitation accepted",
      });
      return id;
    });
  } catch (err) {
    return toActionFailure(err, "accept-invitation");
  }
  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_TENANT_COOKIE, tenantId, activeTenantCookieOptions);
  redirect("/dashboard");
}

export type ResendResult = "sent" | "rate_limited" | "failed";

/** Sends the confirmation email again, only ever to the signed-in account's own address. Supabase Auth limits how often. */
export async function resendConfirmationAction(): Promise<ResendResult> {
  const session = await getServerSessionContext();
  if (!session.email || session.impersonation) return "failed";
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.resend({ type: "signup", email: session.email });
  if (!error) return "sent";
  if (error.status === 429) return "rate_limited";
  console.error("[onboarding] confirmation email could not be sent again", error.code ?? error.message);
  return "failed";
}
