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
  if (session.impersonation) return { ok: false, error: "impersonation_active" };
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

const markReadSchema = z
  .object({
    ids: z.array(z.string().uuid()).min(1).max(100).optional(),
    upToSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine((v) => !(v.ids && v.upToSeq), { message: "ids and upToSeq are exclusive" });

/**
 * Phase 7 per-user read receipts. Inserts the caller's own rows into notification_reads (the DB
 * guard forces user_id = session user and checks the alert is visible to them under RLS), so one
 * member reading an alert never clears it for anyone else. Reading a surge summary also reads its
 * members. No input = everything visible and unread (capped); `upToSeq` = everything up to the
 * cursor the client last rendered (a stale tab never marks alerts it has not shown).
 */
export async function markNotificationsReadAction(input: { ids?: string[]; upToSeq?: number } = {}): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.view", "notifications.read");
  if (!guard.ok) return guard.failure;
  const parsed = markReadSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  const { ids, upToSeq } = parsed.data;
  try {
    await withTenant(async (tx) => {
      const filter = ids
        ? sql`(n.id = any(${`{${ids.join(",")}}`}::uuid[]) or n.batch_of = any(${`{${ids.join(",")}}`}::uuid[]))`
        : upToSeq !== undefined
          ? sql`n.seq <= ${upToSeq}`
          : sql`true`;
      const rows = await tx.execute<{ notification_id: string }>(sql`
        insert into public.notification_reads (tenant_id, notification_id)
        select n.tenant_id, n.id from public.notifications n
        where ${filter}
          and not exists (select 1 from public.notification_reads r where r.tenant_id = n.tenant_id and r.notification_id = n.id)
        order by n.seq desc
        limit 5000
        on conflict do nothing
        returning notification_id`);
      if (rows.length === 0) return;
      await logAction(tx, {
        action: ids ? AUDIT_ACTIONS.notificationsRead : AUDIT_ACTIONS.notificationsReadAll,
        entityType: "notification",
        entityId: ids && ids.length === 1 ? ids[0] : undefined,
        summary: `Marked ${rows.length} notifications read`,
        metadata: { count: rows.length, scope: ids ? "ids" : upToSeq !== undefined ? "up_to_seq" : "all" },
      });
    });
  } catch (err) {
    return toActionFailure(err, "notifications-read");
  }
  revalidatePath("/", "layout");
  return { ok: true };
}
