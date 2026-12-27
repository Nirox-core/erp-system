/** Who did it, as shown in History, the action log and stock movements. Pure, so it is unit-testable. */
export type AuditActor = {
  /**
   * system = no person (jobs, webhooks, public links); support = platform staff; former = someone who is not an active
   * member any more, or who has no name this reader may see.
   */
  kind: "member" | "system" | "former" | "support";
  name: string | null;
  /** Only for readers who may see colleagues' addresses. */
  email: string | null;
};

/** Written by platform staff about a workspace (app.platform_audit). */
const PLATFORM_ACTION = /^(admin|impersonation)\./;

/**
 * `name` and `email` come from a join on public.users. Row-level security returns only current members of the workspace,
 * so a person who left has neither: their address cannot leak from here.
 */
export function resolveActor(row: {
  userId: string | null;
  name: string | null | undefined;
  email?: string | null;
  actorType?: string;
  action?: string;
}): AuditActor {
  const nobody = { name: null, email: null };
  if (row.actorType === "impersonated_admin") return { kind: "support", ...nobody };
  if (!row.userId) return { kind: "system", ...nobody };
  const name = row.name?.trim() || null;
  const email = row.email?.trim() || null;
  if (name) return { kind: "member", name, email: email === name ? null : email };
  if (email) return { kind: "member", name: email, email: null };
  return { kind: PLATFORM_ACTION.test(row.action ?? "") ? "support" : "former", ...nobody };
}
