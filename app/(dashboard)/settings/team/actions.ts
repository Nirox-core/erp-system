"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import { withTenant } from "@/lib/db";
import type { ActionResult } from "@/lib/db/errors";
import { TENANT_ROLES } from "@/types";

const roleSchema = z.enum(TENANT_ROLES);

const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: roleSchema,
});

/** Admin check happens three times: here (RBAC), in the RPC (app.current_role()), and in RLS. */
export async function inviteMemberAction(input: z.input<typeof inviteSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("members.manage", "team.invite");
  if (!guard.ok) return guard.failure;
  const parsed = inviteSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  const { email, role } = parsed.data;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ id: string }>(
        sql`select app.rpc_member_invite(${email}, ${role}) as id`
      );
      await logAction(tx, {
        action: AUDIT_ACTIONS.memberInvited,
        entityType: "tenant_invitation",
        entityId: rows[0]?.id ?? null,
        summary: `Invited ${email} as ${role}`,
        after: { email, role },
      });
    });
  } catch (err) {
    return toActionFailure(err, "team-invite");
  }
  revalidatePath("/settings/team");
  return { ok: true };
}

const idSchema = z.object({ id: z.guid() });

export async function revokeInvitationAction(input: { id: string }): Promise<ActionResult> {
  const guard = await guardTenantAction("members.manage", "team.revoke_invitation");
  if (!guard.ok) return guard.failure;
  const parsed = idSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ email: string; role: string }>(
        sql`select * from app.rpc_member_revoke_invitation(${parsed.data.id}::uuid)`
      );
      await logAction(tx, {
        action: AUDIT_ACTIONS.memberInvitationRevoked,
        entityType: "tenant_invitation",
        entityId: parsed.data.id,
        summary: `Invitation revoked for ${rows[0]?.email ?? "unknown"}`,
        before: { email: rows[0]?.email ?? null, role: rows[0]?.role ?? null, status: "pending" },
        after: { status: "revoked" },
      });
    });
  } catch (err) {
    return toActionFailure(err, "team-revoke");
  }
  revalidatePath("/settings/team");
  return { ok: true };
}

const roleChangeSchema = z.object({ membershipId: z.guid(), role: roleSchema });

export async function changeMemberRoleAction(input: z.input<typeof roleChangeSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("members.manage", "team.change_role");
  if (!guard.ok) return guard.failure;
  const parsed = roleChangeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  try {
    await withTenant(async (tx) => {
      // The RPC refuses self-changes and never leaves the workspace without a tenant_admin.
      const rows = await tx.execute<{ member_user_id: string; old_role: string; new_role: string }>(
        sql`select * from app.rpc_member_set_role(${parsed.data.membershipId}::uuid, ${parsed.data.role})`
      );
      const row = rows[0];
      await logAction(tx, {
        action: AUDIT_ACTIONS.memberRoleChanged,
        entityType: "tenant_membership",
        entityId: parsed.data.membershipId,
        summary: `Role changed from ${row?.old_role ?? "?"} to ${row?.new_role ?? "?"}`,
        before: { user_id: row?.member_user_id ?? null, role: row?.old_role ?? null },
        after: { user_id: row?.member_user_id ?? null, role: row?.new_role ?? null },
        // Unchanged fields are left out of before and after, so this says whose role it was.
        metadata: row ? { user_ref: row.member_user_id } : {},
      });
    });
  } catch (err) {
    return toActionFailure(err, "team-role");
  }
  revalidatePath("/settings/team");
  return { ok: true };
}

const removeSchema = z.object({ membershipId: z.guid() });

export async function removeMemberAction(input: z.input<typeof removeSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("members.manage", "team.remove");
  if (!guard.ok) return guard.failure;
  const parsed = removeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ member_user_id: string; old_role: string }>(
        sql`select * from app.rpc_member_remove(${parsed.data.membershipId}::uuid)`
      );
      const row = rows[0];
      await logAction(tx, {
        action: AUDIT_ACTIONS.memberRemoved,
        entityType: "tenant_membership",
        entityId: parsed.data.membershipId,
        summary: `Member removed (${row?.old_role ?? "?"})`,
        before: { user_id: row?.member_user_id ?? null, role: row?.old_role ?? null },
      });
    });
  } catch (err) {
    return toActionFailure(err, "team-remove");
  }
  revalidatePath("/settings/team");
  return { ok: true };
}
