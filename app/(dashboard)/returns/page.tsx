import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import type { CreateReturnData, ReturnOrderOption } from "@/components/returns/create-return-sheet";
import type { ReturnDrawerProps } from "@/components/returns/return-drawer";
import { ReturnsWorkbench } from "@/components/returns/returns-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { firstValues, type RawSearchParams } from "@/lib/filter-input";
import { listOrderBatchAllocations } from "@/lib/inventory/queries";
import { formatUnits, parseUnits } from "@/lib/money/decimal";
import type { OrderListItem } from "@/lib/orders/dto";
import { getInvoice, getOrder, listCashRefundRegisters, listOrders } from "@/lib/orders/queries";
import { orderListFiltersSchema } from "@/lib/orders/schemas";
import type { ReturnDetail } from "@/lib/returns/dto";
import { getReturnRequestDetail, listMarketplaceClaims, listReturnableLines, listReturnRequests } from "@/lib/returns/queries";
import { getShellData } from "@/lib/tenant/queries";
import type { MembershipRole } from "@/types";

export const dynamic = "force-dynamic";

/** Only these can have a return. */
const RETURNABLE = ["delivered", "shipped", "return_rto"] as const;

/** Picks fields by name: warehouse staff open this form too, so no amount may reach the browser. */
const toOption = (o: OrderListItem): ReturnOrderOption => ({
  id: o.id, ref: o.orderNumber ?? o.externalOrderId ?? o.id, channel: o.channel, status: o.status, customerName: o.customerName, placedAt: o.placedAt,
});

async function loadCreate(orderId: string | undefined, query: string): Promise<CreateReturnData | null> {
  if (orderId) {
    const [order, lines, warehouses] = await Promise.all([getOrder(orderId), listReturnableLines(orderId), listWarehouses()]);
    if (!order) return null;
    const location = warehouses.find((w) => w.id === order.warehouseId);
    const shipped = (RETURNABLE as readonly string[]).includes(order.status);
    return { query, orders: [], order: { ...toOption(order), location: location ? `${location.code} — ${location.name}` : null, shipped, lines } };
  }
  const lists = await Promise.all(RETURNABLE.map((status) => listOrders(orderListFiltersSchema.parse({ status, q: query || undefined, pageSize: 10 }))));
  const orders = lists.flatMap((l) => l.rows.map(toOption)).sort((a, b) => b.placedAt.localeCompare(a.placedAt)).slice(0, 15);
  return { query, orders, order: null };
}

async function loadReceive(detail: ReturnDetail, timeZone: string): Promise<ReturnDrawerProps["receive"]> {
  const shipped = await listOrderBatchAllocations(detail.orderId);
  return {
    batches: shipped
      .filter((b) => /[1-9]/.test(b.returnableQty))
      .map((b) => ({ id: b.batchId, productId: b.productId, batchNumber: b.batchNumber, expiryDate: b.expiryDate, quantity: b.returnableQty })),
    today: new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()),
  };
}

/** What a refund resolution still leaves to pay back, never more than its credit note. */
function stillOwed(detail: ReturnDetail, owedToBuyer: string | undefined): string {
  const note = detail.money?.creditNote;
  if (!note || !owedToBuyer) return "0";
  const paid = (detail.money?.refunds ?? []).filter((r) => r.creditNoteId === note.id).reduce((sum, r) => sum + parseUnits(r.amount), BigInt(0));
  const left = parseUnits(note.amount) - paid;
  const owed = parseUnits(owedToBuyer);
  const due = left < owed ? left : owed;
  return due > BigInt(0) ? formatUnits(due) : "0";
}

async function loadResolve(detail: ReturnDetail): Promise<ReturnDrawerProps["resolve"]> {
  const invoiceId = detail.money?.quote?.invoiceId;
  const [registers, warehouses, invoice] = await Promise.all([listCashRefundRegisters(), listWarehouses(), invoiceId ? getInvoice(invoiceId) : null]);
  return {
    registers,
    warehouses: warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name })),
    creditNotes: (invoice?.creditNotes ?? []).map((n) => ({ id: n.id, creditNumber: n.creditNumber })),
    stillOwed: stillOwed(detail, invoice?.owedToBuyer),
  };
}

export default async function ReturnsPage({ searchParams }: { searchParams: Promise<RawSearchParams> }) {
  const session = await requirePagePermission("returns.view", "/returns");
  const role = session.role as MembershipRole;
  const t = await getTranslations("returns");
  const raw = firstValues(await searchParams);
  const canViewClaims = can(role, "returns.view_claims");
  const canCreate = can(role, "returns.create");
  const openNew = canCreate && raw.new === "1";
  const orderId = openNew ? raw.orderId : undefined;
  if ([raw.returnId, orderId].some((id) => id && !z.guid().safeParse(id).success)) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const claimsTab = canViewClaims && raw.tab === "claims";
  const [claims, requests, detail, create, shell] = await Promise.all([
    claimsTab ? listMarketplaceClaims(raw) : null,
    // The order of the "new return" form is not a list filter.
    claimsTab ? null : listReturnRequests({ ...raw, orderId: openNew ? undefined : raw.orderId }),
    raw.returnId ? getReturnRequestDetail(raw.returnId) : null,
    openNew ? loadCreate(orderId, (raw.orderQ ?? "").slice(0, 200)) : null,
    getShellData(),
  ]);
  if ((raw.returnId && !detail) || (openNew && !create)) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const timeZone = shell.tenant.timezone ?? "UTC";
  const [receive, resolve] = detail
    ? await Promise.all([can(role, "returns.receive") ? loadReceive(detail, timeZone) : null, can(role, "returns.resolve") ? loadResolve(detail) : null])
    : [null, null];

  return (
    <ReturnsWorkbench
      view={claims ? { tab: "claims", list: claims } : { tab: "requests", list: requests! }}
      canCreate={canCreate}
      canViewClaims={canViewClaims}
      filters={{ q: raw.q, status: raw.status, source: raw.source, resolution: raw.resolution }}
      timeZone={timeZone}
      create={create}
      detail={
        detail && {
          detail,
          receive,
          resolve,
          // The history read answers for this record type to Tenant Admins only.
          historySlot:
            role === "tenant_admin" ? (
              <Suspense fallback={<Skeleton className="h-16 w-full" />}>
                <EntityHistoryTab entityType="return_request" entityId={detail.id} />
              </Suspense>
            ) : null,
        }
      }
    />
  );
}
