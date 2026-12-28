import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import type { OrderRefunds } from "@/components/orders/order-detail-drawer";
import { OrdersWorkbench } from "@/components/orders/orders-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { CatalogForbiddenError, listTaxProfileOptions, listWarehouses } from "@/lib/catalog/queries";
import { listOrderBatchAllocations } from "@/lib/inventory/queries";
import { MarketplaceForbiddenError, listChannelConnections } from "@/lib/marketplace/queries";
import { listManualStores } from "@/lib/marketplace/store-queries";
import { listStoreCropPrefs } from "@/lib/logistics/label-queries";
import { listB2bAccounts } from "@/lib/orders/queries";
import { OrdersForbiddenError, getInvoice, getOrder, listCashRefundRegisters, listOrderEwayBills, listStoreSales, ORDER_LIST } from "@/lib/orders/queries";
import type { OrderDetail } from "@/lib/orders/dto";
import { listInvoiceRefunds } from "@/lib/returns/queries";
import { loadList, openDefault } from "@/lib/search/page";
import { getTransportSettings } from "@/lib/tax/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

/** An order has one live tax invoice; that is where its refunds are booked. */
async function loadOrderRefunds(order: OrderDetail, canRefund: boolean): Promise<OrderRefunds | null> {
  const row = order.invoices.find((i) => i.source === "erp" && i.invoiceType === "tax_invoice" && !["draft", "void"].includes(i.status));
  if (!row) return null;
  const [invoice, refunds, registers] = await Promise.all([getInvoice(row.id), listInvoiceRefunds(row.id), canRefund ? listCashRefundRegisters() : null]);
  return invoice && { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, currency: invoice.currency, owedToBuyer: invoice.owedToBuyer, refunds, registers };
}

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("orders.view", "/orders");
  const t = await getTranslations("orders");
  const raw = await searchParams;
  const openNew = optional(raw.new) === "1";
  const requestedId = openNew ? undefined : optional(raw.orderId);
  if (requestedId && !z.guid().safeParse(requestedId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const orderId = requestedId;

  await openDefault("orders", "main", raw, "/orders");
  const { list, refused } = await loadList(ORDER_LIST, raw, { role: session.role }).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  if (refused) return <ListRefused reason={refused} href="/orders" />;

  const canManage = can(session.role, "orders.manage");
  const canLogisticsView = can(session.role, "logistics.view");
  const canLogisticsDispatch = can(session.role, "logistics.dispatch");
  const canManageShippingMode = can(session.role, "orders.manage");
  const detail = orderId ? await getOrder(orderId) : null;
  if (orderId && !detail) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const [warehouses, accounts, taxProfiles, connections, stores, storeSales, shell, ewayBills, batchAllocations, orderRefunds, transport, storeCropPrefs] = await Promise.all([
    listWarehouses().catch((err: unknown) => {
      if (err instanceof CatalogForbiddenError) return [];
      throw err;
    }),
    canManage
      ? listB2bAccounts().catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    canManage
      ? listTaxProfileOptions().catch((err: unknown) => {
          if (err instanceof CatalogForbiddenError) return [];
          console.error("[orders] tax profiles failed", err);
          return [];
        })
      : Promise.resolve([]),
    listChannelConnections().catch((err: unknown) => {
      if (err instanceof MarketplaceForbiddenError) return [];
      throw err;
    }),
    listManualStores(),
    can(session.role, "orders.view_money") ? listStoreSales() : Promise.resolve([]),
    getShellData(),
    detail && can(session.role, "invoices.eway") ? listOrderEwayBills(detail.id) : Promise.resolve([]),
    detail && can(session.role, "inventory.ledger") ? listOrderBatchAllocations(detail.id) : Promise.resolve([]),
    detail && can(session.role, "invoices.view") ? loadOrderRefunds(detail, can(session.role, "refunds.manage")) : null,
    canManage ? getTransportSettings() : null,
    canLogisticsDispatch
      ? listStoreCropPrefs().catch((err: unknown) => {
          console.error("[orders] store crop prefs failed", err);
          return [];
        })
      : Promise.resolve([]),
  ]);

  const historySlot = detail ? (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <EntityHistoryTab entityType="order" entityId={detail.id} />
    </Suspense>
  ) : null;

  return (
    <div className="mx-auto w-full max-w-7xl">
      <OrdersWorkbench
        list={list}
        nowMs={Date.now()}
        canManage={canManage}
        canFulfil={can(session.role, "orders.fulfil")}
        canDocuments={can(session.role, "orders.documents")}
        canViewMoney={can(session.role, "orders.view_money")}
        canOverrideTax={can(session.role, "tax.override")}
        canSaveTaxOnItem={can(session.role, "catalog.manage")}
        transport={transport}
        canLogisticsView={canLogisticsView}
        canLogisticsDispatch={canLogisticsDispatch}
        canManageShippingMode={canManageShippingMode}
        detail={detail}
        ewayBills={ewayBills}
        batchAllocations={batchAllocations}
        orderRefunds={orderRefunds}
        canCreateReturn={can(session.role, "returns.create")}
        openNew={openNew}
        presetAccountId={optional(raw.accountId) ?? null}
        warehouses={warehouses}
        accounts={accounts}
        taxProfiles={taxProfiles}
        connections={connections}
        stores={stores}
        storeCropPrefs={storeCropPrefs}
        storeSales={storeSales}
        canExport={can(session.role, "orders.export")}
        sandbox={shell.tenant.sandboxMode}
        baseCurrency={shell.tenant.baseCurrency}
        timeZone={shell.tenant.timezone ?? "UTC"}
        historySlot={historySlot}
      />
    </div>
  );
}
