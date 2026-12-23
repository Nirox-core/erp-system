import { forbidden } from "next/navigation";

import { OverviewWorkbench } from "@/components/reconciliation/overview-workbench";
import { can } from "@/lib/auth/rbac";
import { requirePagePermission } from "@/lib/auth/guards";
import { getInventoryValuation, getPayablesReport, getReceivablesReport } from "@/lib/procurement/queries";
import { getFreightReport, listSettlements } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";

export const dynamic = "force-dynamic";

export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = (await searchParams).page;
  const page = Math.max(1, Math.trunc(Number(Array.isArray(raw) ? raw[0] : raw)) || 1);
  const session = await requirePagePermission("reconciliation.view", "/reconciliation");
  const canManage = can(session.role, "reconciliation.manage");

  const [settlements, open, freight, valuation] = await Promise.all([
    listSettlements({ pageSize: 10 }),
    listSettlements({ status: "open", pageSize: 100 }),
    getFreightReport({ pageSize: 1 }),
    getInventoryValuation({ page, pageSize: 10 }),
  ]);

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

  return (
    <OverviewWorkbench settlements={settlements.rows} open={open} valuation={valuation} freight={freight.summary} payables={payables} receivables={receivables} canManage={canManage} />
  );
}