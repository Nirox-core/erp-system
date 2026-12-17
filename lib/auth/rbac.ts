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
  // Phase 3 catalog / inventory. Cost price and margin are visible to admins and operations
  // managers only; every other role receives cost-stripped DTOs and CSV rows.
  "catalog.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "catalog.view_cost": ["tenant_admin", "operations_manager"],
  "catalog.manage": ["tenant_admin", "operations_manager"],
  "catalog.export": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "inventory.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "inventory.ledger": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "inventory.adjust": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "inventory.settings": ["tenant_admin", "operations_manager"],
  "inventory.export": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  // Phase 4 marketplaces. Everyone can see which channels a SKU is live on; only admins and
  // operations managers touch connections, keys, mappings, listings, buffer rules, or the queue.
  // Credential values are never readable by any role (write-only + masked preview for managers).
  "channels.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "channels.manage": ["tenant_admin", "operations_manager"],
  "channels.sync_logs": ["tenant_admin", "operations_manager"],
  "listings.manage": ["tenant_admin", "operations_manager"],
} as const satisfies Record<string, readonly MembershipRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: MembershipRole | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly MembershipRole[]).includes(role);
}

export class ForbiddenError extends Error {
  readonly permission: Permission;
  constructor(permission: Permission) {
    super(`Missing permission: ${permission}`);
    this.permission = permission;
    this.name = "ForbiddenError";
  }
}
