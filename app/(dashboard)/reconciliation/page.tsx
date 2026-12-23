import { forbidden } from "next/navigation";

import { OverviewWorkbench } from "@/components/reconciliation/overview-workbench";
import { can } from "@/lib/auth/rbac";
import { requirePagePermission } from "@/lib/auth/guards";
import { getPayablesReport, getReceivablesReport } from "@/lib/procurement/queries";
import { getFreightReport, listSettlements } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function ReconciliationPage() {
  const session = await requirePagePermission("reconciliation.view", "/reconciliation");
  const canManage = can(session.role, "reconciliation.manage");

  const [settlements, freight] = await Promise.all([listSettlements({ pageSize: 10 }), getFreightReport({ pageSize: 1 })]);

  const payables = can(session.role, "procurement.view")
    ? await getPayablesReport({ pageSize: 1 }).catch((err: unknown) => {
        if (err instanceof OrdersForbiddenError) return null;
        throw err;
      })
    : null;
  const receivables = await getReceivablesReport({ pageSize: 1 }).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });

  await getShellData();

  return (
    <OverviewWorkbench settlements={settlements.rows} freight={freight.summary} payables={payables} receivables={receivables} canManage={canManage} />
  );
}