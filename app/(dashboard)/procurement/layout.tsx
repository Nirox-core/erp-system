import { forbidden, redirect } from "next/navigation";

import { ProcurementSubnav } from "@/components/procurement/procurement-subnav";
import { recordDenied, signInPath, workspaceEntryPath } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getServerSessionContext, hasTenantSession } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

export default async function ProcurementLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSessionContext();
  if (!session.userId) redirect(await signInPath(session, "/procurement"));
  if (!hasTenantSession(session)) redirect(await workspaceEntryPath(session, "/procurement"));
  const canViewSuppliers = can(session.role, "procurement.view");
  const canReceive = can(session.role, "procurement.receive");
  if (!canViewSuppliers && !canReceive) {
    await recordDenied(session, "procurement.view", "/procurement");
    forbidden();
  }
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-1">
      <ProcurementSubnav canViewSuppliers={canViewSuppliers} />
      {children}
    </div>
  );
}