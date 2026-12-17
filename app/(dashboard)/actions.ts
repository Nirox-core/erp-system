"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, recordDenied, toActionFailure } from "@/lib/auth/guards";
import { ACTIVE_TENANT_COOKIE, activeTenantCookieOptions } from "@/lib/auth/server";
import { withTenant, withVerifiedTenant } from "@/lib/db";
import type { ActionResult } from "@/lib/db/errors";

const switchSchema = z.object({ tenantId: z.string().uuid() });

/**
 * Switches the active workspace. The target must be one of the caller's DB-verified
 * memberships; Postgres re-checks membership when entering the new context, and the switch is
 * logged inside that new tenant's transaction before the preference cookie changes.
 */
export async function switchWorkspaceAction(input: { tenantId: string }): Promise<ActionResult> {
  const guard = await guardTenantAction(null, "workspace.switch");
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  const parsed = switchSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  const target = parsed.data.tenantId;
  if (target === session.tenantId) return { ok: true };

  if (!session.memberships.some((m) => m.tenantId === target)) {
    await recordDenied(session, "dashboard.view", `workspace.switch:${target} (not a member)`);
    return { ok: false, error: "forbidden" };
  }

  try {
    await withVerifiedTenant(session.accessToken, target, (tx) =>
      logAction(tx, {
        action: AUDIT_ACTIONS.workspaceSwitched,
        entityType: "tenant",
        entityId: target,
        summary: "Switched into this workspace",
        before: { tenant_id: session.tenantId },
        after: { tenant_id: target },
      })
    );
  } catch (err) {
    return toActionFailure(err, "workspace-switch");
  }

  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_TENANT_COOKIE, target, activeTenantCookieOptions);
  revalidatePath("/", "layout");
  return { ok: true };
}

/**
 * Marks the workspace's notifications read. Read state is workspace-wide in Phase 2 (per-user
 * receipts arrive with live alerts in Phase 7), so the change is action-logged with its count.
 */
export async function markNotificationsReadAction(): Promise<ActionResult> {
  const guard = await guardTenantAction(null, "notifications.read");
  if (!guard.ok) return guard.failure;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`update public.notifications set read_at = now() where read_at is null returning id`
      );
      if (rows.length === 0) return;
      await logAction(tx, {
        action: AUDIT_ACTIONS.notificationsReadAll,
        entityType: "notification",
        summary: `Marked ${rows.length} notifications read`,
        metadata: { count: rows.length },
      });
    });
  } catch (err) {
    return toActionFailure(err, "notifications-read");
  }
  revalidatePath("/", "layout");
  return { ok: true };
}
