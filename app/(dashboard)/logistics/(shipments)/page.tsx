import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { ShipmentsWorkbench } from "@/components/logistics/shipments-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { CatalogForbiddenError, listWarehouses } from "@/lib/catalog/queries";
import {
  getActiveShipmentId,
  getCourierCatalog,
  getShipmentDetail,
  listDispatchQueue,
  listCourierConnections,
  SHIPMENT_LIST,
} from "@/lib/logistics/queries";
import { pageSchema } from "@/lib/logistics/schemas";
import { getOrder } from "@/lib/orders/queries";
import { copyableOrigin } from "@/lib/logistics/public-origin";
import { loadList, openDefault } from "@/lib/search/page";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function LogisticsShipmentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("logistics.view", "/logistics");
  const t = await getTranslations("logistics");
  const raw = await searchParams;
  const orderId = optional(raw.orderId);
  const shipmentId = optional(raw.shipmentId);
  if (orderId && !z.guid().safeParse(orderId).success) {
    return <Alert variant="destructive">{t("emptyShipments")}</Alert>;
  }
  if (shipmentId && !z.guid().safeParse(shipmentId).success) {
    return <Alert variant="destructive">{t("emptyShipments")}</Alert>;
  }

  if (orderId) {
    const active = await getActiveShipmentId(orderId);
    if (active) redirect(`/logistics?shipmentId=${active}`);
  }

  const canDispatch = can(session.role, "logistics.dispatch");
  const canCancel = can(session.role, "logistics.cancel");
  const canViewCost = can(session.role, "logistics.view_cost");

  const view = canDispatch && optional(raw.view) === "dispatch" ? "dispatch" : "shipments";
  if (view === "shipments") await openDefault("shipments", "main", raw, "/logistics");
  const paging = pageSchema.safeParse({ page: optional(raw.page), pageSize: optional(raw.pageSize) });

  const [{ list, refused }, dispatchPage, shell, connections, warehouses] = await Promise.all([
    loadList(SHIPMENT_LIST, view === "shipments" ? raw : {}, { role: session.role, lenient: true }),
    view === "dispatch" ? listDispatchQueue(paging.success ? paging.data : {}) : { rows: [], total: 0, page: 1, pageSize: 25 },
    getShellData(),
    canDispatch
      ? listCourierConnections().catch((err) => {
          // The list only drives the sandbox button; the page still works without it.
          console.error("[logistics] courier list failed", err instanceof Error ? err.message : typeof err);
          return [];
        })
      : Promise.resolve([]),
    listWarehouses().catch((err: unknown) => {
      if (err instanceof CatalogForbiddenError) return [];
      throw err;
    }),
  ]);
  if (refused) return <ListRefused reason={refused} href="/logistics" />;

  const dispatchOrder = orderId && canDispatch ? await getOrder(orderId) : null;
  if (orderId && canDispatch && !dispatchOrder) {
    return <Alert variant="destructive">{t("emptyDispatch")}</Alert>;
  }
  const dispatchQueueItem =
    (dispatchOrder && dispatchPage.rows.find((r) => r.orderId === dispatchOrder.id)) || null;

  const shipmentDetail = shipmentId ? await getShipmentDetail(shipmentId) : null;
  if (shipmentId && !shipmentDetail) {
    return <Alert variant="destructive">{t("emptyShipments")}</Alert>;
  }

  const sandboxEnabled = connections.some((c) => c.sandbox && c.status !== "disconnected");
  const weightUnit = (shell.tenant.weightUnit === "lb" ? "lb" : "kg") as "kg" | "lb";
  const dimensionUnit = (shell.tenant.dimensionUnit === "in" ? "in" : "cm") as "cm" | "in";
  const publicTrackBase = await copyableOrigin();

  const historySlot =
    shipmentDetail && shipmentId ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="shipment" entityId={shipmentId} />
      </Suspense>
    ) : null;

  return (
    <ShipmentsWorkbench
      list={list}
      providers={getCourierCatalog().map((c) => ({ id: c.id, name: c.name }))}
      warehouses={warehouses.map((w) => ({ id: w.id, name: w.name }))}
      view={view}
      dispatch={dispatchPage}
      canDispatch={canDispatch}
      canViewCost={canViewCost}
      canCancel={canCancel}
      dispatchOrder={dispatchOrder}
      dispatchQueueItem={dispatchQueueItem}
      shipmentDetail={shipmentDetail}
      sandboxEnabled={sandboxEnabled || shell.tenant.sandboxMode}
      sandboxWorkspace={shell.tenant.sandboxMode}
      weightUnit={weightUnit}
      dimensionUnit={dimensionUnit}
      publicTrackBase={publicTrackBase}
      timeZone={shell.tenant.timezone ?? "UTC"}
      historySlot={historySlot}
    />
  );
}