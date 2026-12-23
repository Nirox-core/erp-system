import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { PurchaseOrdersWorkbench } from "@/components/procurement/purchase-orders-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { AI_CREDIT_COST } from "@/lib/ai/runtime";
import { can } from "@/lib/auth/rbac";
import { getServerSessionContext, hasTenantSession } from "@/lib/auth/server";
import { listWarehouses } from "@/lib/catalog/queries";
import {
  getPurchaseOrder,
  getReceivingDetail,
  listPurchaseOrders,
  listReceivableOrders,
  listSuppliers,
} from "@/lib/procurement/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function ProcurementPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getServerSessionContext();
  if (!hasTenantSession(session)) forbidden();
  const canView = can(session.role, "procurement.view");
  const canReceive = can(session.role, "procurement.receive");
  if (!canView && !canReceive) forbidden();

  const t = await getTranslations("procurement");
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    q: one(raw.q),
    status: one(raw.status),
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };

  const costBlind = !canView;
  let list;
  try {
    list = costBlind ? await listReceivableOrders(filters) : await listPurchaseOrders(filters);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const poId = one(raw.poId);
  if (poId && !z.string().uuid().safeParse(poId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }

  const [purchaseOrder, receiving, suppliers, warehouses, shell] = await Promise.all([
    poId && canView ? getPurchaseOrder(poId) : Promise.resolve(null),
    poId && canReceive ? getReceivingDetail(poId) : Promise.resolve(null),
    canView
      ? listSuppliers({ pageSize: 100 }).catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return { rows: [], totalRows: 0, page: 1, pageSize: 100 };
          throw err;
        })
      : Promise.resolve({ rows: [], totalRows: 0, page: 1, pageSize: 100 }),
    canView || canReceive ? listWarehouses() : Promise.resolve([]),
    getShellData(),
  ]);

  if (poId && canView && !purchaseOrder && !costBlind) return <Alert variant="destructive">{t("notFound")}</Alert>;
  if (poId && costBlind && !receiving) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const historySlot =
    purchaseOrder && canView ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="purchase_order" entityId={purchaseOrder.id} />
      </Suspense>
    ) : null;

  return (
    <PurchaseOrdersWorkbench
      costBlind={costBlind}
      rows={list.rows}
      totalRows={list.totalRows}
      filters={filters}
      purchaseOrder={purchaseOrder}
      receiving={receiving}
      canManage={can(session.role, "procurement.manage")}
      canReceive={canReceive}
      canPay={can(session.role, "procurement.pay")}
      canVoidPayment={can(session.role, "procurement.void_payment")}
      suppliers={suppliers.rows}
      warehouses={warehouses}
      baseCurrency={costBlind ? null : shell.tenant.baseCurrency}
      billScanCost={AI_CREDIT_COST.bill_ocr}
      historySlot={historySlot}
    />
  );
}