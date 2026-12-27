import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { PurchaseOrdersWorkbench } from "@/components/procurement/purchase-orders-workbench";
import { ReceivingWorkbench } from "@/components/procurement/receiving-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { AI_CREDIT_COST } from "@/lib/ai/runtime";
import { can } from "@/lib/auth/rbac";
import { getServerSessionContext, hasTenantSession } from "@/lib/auth/server";
import { listWarehouses } from "@/lib/catalog/queries";
import {
  getPurchaseOrder,
  getReceivingDetail,
  listReceivableOrders,
  listSuppliers,
  PURCHASE_ORDER_LIST,
} from "@/lib/procurement/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { loadList, openDefault } from "@/lib/search/page";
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
  const onForbidden = (err: unknown): never => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  };

  const poId = one(raw.poId);
  if (poId && !z.guid().safeParse(poId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }

  if (!canView) {
    const count = (value: string | undefined, fallback: number, max: number) => Math.min(Math.max(Math.trunc(Number(value ?? fallback)) || fallback, 1), max);
    const query = one(raw.q)?.slice(0, 200);
    const [received, detail, places] = await Promise.all([
      listReceivableOrders({ q: query, page: count(one(raw.page), 1, 10_000), pageSize: count(one(raw.pageSize), 25, 100) }),
      poId ? getReceivingDetail(poId) : null,
      listWarehouses(),
    ]).catch(onForbidden);
    if (poId && !detail) return <Alert variant="destructive">{t("notFound")}</Alert>;
    return <ReceivingWorkbench list={received} query={query ?? ""} detail={detail} canReceive={canReceive} warehouses={places} />;
  }

  await openDefault("purchase_orders", "main", raw, "/procurement");
  const { list, refused } = await loadList(PURCHASE_ORDER_LIST, raw, { role: session.role, lenient: true }).catch(onForbidden);
  if (refused) return <ListRefused reason={refused} href="/procurement" />;

  const [purchaseOrder, receiving, suppliers, warehouses, shell] = await Promise.all([
    poId ? getPurchaseOrder(poId) : Promise.resolve(null),
    poId && canReceive ? getReceivingDetail(poId) : Promise.resolve(null),
    listSuppliers({ pageSize: 100 }),
    listWarehouses(),
    getShellData(),
  ]);

  if (poId && !purchaseOrder) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const historySlot =
    purchaseOrder ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="purchase_order" entityId={purchaseOrder.id} />
      </Suspense>
    ) : null;

  return (
    <PurchaseOrdersWorkbench
      list={list}
      purchaseOrder={purchaseOrder}
      receiving={receiving}
      canManage={can(session.role, "procurement.manage")}
      canReceive={canReceive}
      canPay={can(session.role, "procurement.pay")}
      canVoidPayment={can(session.role, "procurement.void_payment")}
      suppliers={suppliers.rows}
      warehouses={warehouses}
      baseCurrency={shell.tenant.baseCurrency}
      timeZone={shell.tenant.timezone ?? "UTC"}
      billScanCost={AI_CREDIT_COST.bill_ocr}
      historySlot={historySlot}
    />
  );
}