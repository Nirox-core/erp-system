import { LogisticsSubnav } from "@/components/logistics/logistics-subnav";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";

export const dynamic = "force-dynamic";

export default async function LogisticsLayout({ children }: { children: React.ReactNode }) {
  const session = await requirePagePermission("logistics.view", "/logistics");
  const canDispatch = can(session.role, "logistics.dispatch");
  const canRto = can(session.role, "logistics.rto");
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-1">
      <LogisticsSubnav canDispatch={canDispatch} canRto={canRto} canFulfil={can(session.role, "orders.fulfil")} />
      {children}
    </div>
  );
}