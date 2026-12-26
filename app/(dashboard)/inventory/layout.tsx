import { InventorySubnav } from "@/components/inventory/inventory-subnav";
import { can } from "@/lib/auth/rbac";
import { getServerSessionContext, hasTenantSession } from "@/lib/auth/server";

/** The tabs follow the role; every page below checks its own permission again. */
export default async function InventoryLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSessionContext();
  const role = hasTenantSession(session) ? session.role : null;
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4">
      <InventorySubnav canViewLedger={role !== null && can(role, "inventory.ledger")} canCount={role !== null && can(role, "inventory.count")} />
      {children}
    </div>
  );
}