import "server-only";

import { sql } from "drizzle-orm";

import { withPlatformTransaction } from "@/lib/db/pool";

import { IMPERSONATION_TTL_MINUTES } from "./impersonation-cookie";

export type StartedImpersonation = { sessionId: string; tenantId: string; tenantName: string; expiresAt: string };

/** Postgres verifies the super admin, the reason and the target, stores the hash and writes `impersonation.started`. */
export async function startImpersonation(accessToken: string, tenantId: string, reason: string, sessionHash: string): Promise<StartedImpersonation> {
  return withPlatformTransaction(accessToken, async (tx) => {
    const rows = await tx.execute<{ r: { session_id: string; tenant_id: string; tenant_name: string; expires_at: string } }>(
      sql`select app.rpc_admin_impersonation_start(${tenantId}::uuid, ${reason}, ${sessionHash}, ${IMPERSONATION_TTL_MINUTES}::int) as r`
    );
    const r = rows[0]?.r;
    if (!r) throw new Error("Impersonation start returned no session");
    return { sessionId: r.session_id, tenantId: r.tenant_id, tenantName: r.tenant_name, expiresAt: new Date(r.expires_at).toISOString() };
  });
}

/** Revokes this admin's open sessions ("expired": only lapsed ones) and writes `impersonation.ended`. Safe to repeat. */
export async function endImpersonation(accessToken: string, reason: "stopped" | "signed_out" | "expired"): Promise<number> {
  return withPlatformTransaction(accessToken, async (tx) => {
    const rows = await tx.execute<{ n: number }>(sql`select app.rpc_admin_impersonation_stop(${reason}) as n`);
    return rows[0]?.n ?? 0;
  });
}
