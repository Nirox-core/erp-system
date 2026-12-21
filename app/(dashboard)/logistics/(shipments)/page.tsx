import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { ShipmentsWorkbench } from "@/components/logistics/shipments-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import {
  getActiveShipmentId,
  getShipmentDetail,
  listDispatchQueue,
  listCourierConnections,
  listShipments,
} from "@/lib/logistics/queries";
import { shipmentFiltersSchema } from "@/lib/logistics/schemas";
import { getOrder } from "@/lib/orders/queries";
import { copyableOrigin } from "@/lib/logistics/public-origin";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

const pageFiltersSchema = shipmentFiltersSchema.extend({
  view: z.enum(["shipments", "dispatch"]).catch("shipments"),
});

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
  if (orderId && !z.string().uuid().safeParse(orderId).success) {
    return <Alert variant="destructive">{t("emptyShipments")}</Alert>;
  }
  if (shipmentId && !z.string().uuid().safeParse(shipmentId).success) {
    return <Alert variant="destructive">{t("emptyShipments")}</Alert>;
  }

  if (orderId) {
    const active = await getActiveShipmentId(orderId);
    if (active) redirect(`/logistics?shipmentId=${active}`);
  }

  let filters;
  try {
    filters = pageFiltersSchema.parse({
      status: optional(raw.status),
      provider: optional(raw.provider),
      q: optional(raw.q),
      unmanifested: optional(raw.unmanifested),
      page: optional(raw.page),
      pageSize: optional(raw.pageSize),
      view: optional(raw.view),
    });
  } catch {
    return <Alert variant="destructive">{t("emptyShipments")}</Alert>;
  }

  const canDispatch = can(session.role, "logistics.dispatch");
  const canCancel = can(session.role, "logistics.cancel");
  const canViewCost = can(session.role, "logistics.view_cost");

  const [shipments, dispatchPage, shell, connections] = await Promise.all([
    listShipments(filters),
    canDispatch && filters.view === "dispatch" ? listDispatchQueue(filters) : Promise.resolve({ rows: [], total: 0, page: 1, pageSize: filters.pageSize }),
    getShellData(),
    canDispatch
      ? listCourierConnections().catch((err) => {
          // The list only drives the sandbox button; the page still works without it.
          console.error("[logistics] courier list failed", err instanceof Error ? err.message : typeof err);
          return [];
        })
      : Promise.resolve([]),
  ]);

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
      shipments={shipments.rows}
      shipmentTotal={shipments.total}
      dispatchRows={dispatchPage.rows}
      dispatchTotal={dispatchPage.total}
      filters={filters}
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