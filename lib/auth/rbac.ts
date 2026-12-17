import type { MembershipRole } from "@/types";

/**
 * Server-side permission map. The UI hides what a role cannot do, but every server action,
 * route handler, and RPC re-checks — the database re-derives the role from tenant_memberships.
 */
export const PERMISSIONS = {
  "dashboard.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  // Company financials (revenue, AOV) are hidden from Sales Reps, warehouse staff, and viewers.
  "dashboard.financials": ["tenant_admin", "operations_manager"],
  "dashboard.export": ["tenant_admin", "operations_manager"],
  "settings.view": ["tenant_admin", "operations_manager"],
  "settings.manage": ["tenant_admin"],
  "locations.manage": ["tenant_admin", "operations_manager"],
  "members.view": ["tenant_admin", "operations_manager"],
  "members.manage": ["tenant_admin"],
  "billing.manage": ["tenant_admin"],
  "audit.read": ["tenant_admin", "operations_manager"],
  "audit.export": ["tenant_admin"],
} as const satisfies Record<string, readonly MembershipRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: MembershipRole | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly MembershipRole[]).includes(role);
}

export class ForbiddenError extends Error {
  constructor(readonly permission: Permission) {
    super(`Missing permission: ${permission}`);
    this.name = "ForbiddenError";
  }
}
