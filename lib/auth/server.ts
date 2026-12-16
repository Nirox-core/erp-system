import "server-only";

/**
 * Phase 2: Supabase Auth session + `tenant_memberships` resolution.
 * Phase 1 stub — no sign-in flows.
 */

export type SessionContext = {
  userId: string | null;
  tenantId: string | null;
  role: string | null;
};

export async function getServerSessionContext(): Promise<SessionContext> {
  return {
    userId: null,
    tenantId: null,
    role: null,
  };
}