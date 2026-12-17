/** Shared app types — expand per phase. */
export const TENANT_ROLES = [
  "tenant_admin",
  "operations_manager",
  "warehouse_staff",
  "sales_rep",
  "viewer",
] as const;

/** Membership roles. `super_admin` is a platform grant (platform_admins), never a membership. */
export type MembershipRole = (typeof TENANT_ROLES)[number];

export type TenantRole = "super_admin" | MembershipRole;

export function isMembershipRole(value: unknown): value is MembershipRole {
  return typeof value === "string" && (TENANT_ROLES as readonly string[]).includes(value);
}
