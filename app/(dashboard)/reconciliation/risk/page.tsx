import { forbidden } from "next/navigation";

import { RiskWorkbench } from "@/components/reconciliation/risk-workbench";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getRiskSettings } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";

export const dynamic = "force-dynamic";

export default async function RiskPage() {
  const session = await requirePagePermission("risk.view", "/reconciliation/risk");
  let settings;
  try {
    settings = await getRiskSettings();
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
  return <RiskWorkbench settings={settings} canManage={can(session.role, "risk.manage")} />;
}