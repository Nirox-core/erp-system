import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import type { CreateDebitNoteData } from "@/components/procurement/debit-note-create-sheet";
import { DebitNotesWorkbench } from "@/components/procurement/debit-notes-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { firstValues, type RawSearchParams } from "@/lib/filter-input";
import { getPurchaseOrder, getReceivingDetail, getSupplier, listPurchaseOrders, listSuppliers } from "@/lib/procurement/queries";
import { getSupplierReturnDetail, listSupplierReturns } from "@/lib/procurement/supplier-returns";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

/** `forSupplier` / `forPo` in the URL drive the form, so its choices load on the server. null = one of them does not exist. */
async function loadCreate(supplierId: string | undefined, poId: string | undefined, baseCurrency: string | null): Promise<CreateDebitNoteData | null> {
  const [suppliers, warehouses, supplier, orders, po, receiving] = await Promise.all([
    listSuppliers({ pageSize: 100 }),
    listWarehouses(),
    supplierId ? getSupplier(supplierId) : null,
    supplierId ? listPurchaseOrders({ supplierId, pageSize: 100 }) : null,
    poId ? getPurchaseOrder(poId) : null,
    poId ? getReceivingDetail(poId) : null,
  ]);
  if ((supplierId && !supplier) || (poId && (!po || po.supplierId !== supplierId))) return null;
  const listed = suppliers.rows.map((s) => ({ id: s.id, name: s.name, currency: s.currency }));
  const tracked = new Set((receiving?.lines ?? []).filter((l) => l.trackExpiry).map((l) => l.productId));
  const poOptions = (orders?.rows ?? []).filter((o) => o.status !== "draft").map((o) => ({ id: o.id, poNumber: o.poNumber }));
  return {
    suppliers: supplier && !listed.some((s) => s.id === supplier.id) ? [{ id: supplier.id, name: supplier.name, currency: supplier.currency }, ...listed] : listed,
    moreSuppliers: suppliers.totalRows > suppliers.rows.length,
    warehouses: warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name })),
    baseCurrency,
    supplierId: supplier?.id ?? "",
    orders: po && !poOptions.some((o) => o.id === po.id) ? [{ id: po.id, poNumber: po.poNumber }, ...poOptions] : poOptions,
    po: po && {
      id: po.id,
      warehouseId: po.warehouseId,
      lines: po.lines
        .filter((l) => /[1-9]/.test(l.quantityReceived))
        .map((l) => ({ productId: l.productId, sku: l.sku, name: l.name, received: l.quantityReceived, unitCost: l.unitPrice, taxRate: l.taxRate, trackExpiry: tracked.has(l.productId) })),
    },
  };
}

export default async function DebitNotesPage({ searchParams }: { searchParams: Promise<RawSearchParams> }) {
  const session = await requirePagePermission("procurement.view", "/procurement/debit-notes");
  const t = await getTranslations("debitNotes");
  const raw = firstValues(await searchParams);
  const canManage = can(session.role, "procurement.manage");
  const openNew = canManage && raw.new === "1";
  const supplierId = openNew ? raw.forSupplier : undefined;
  const poId = openNew && supplierId ? raw.forPo : undefined;
  if ([raw.debitNoteId, supplierId, poId].some((id) => id && !z.guid().safeParse(id).success)) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const shell = await getShellData();
  const [list, detail, create] = await Promise.all([
    listSupplierReturns({ q: raw.q, status: raw.status, page: raw.page, pageSize: raw.pageSize }),
    raw.debitNoteId ? getSupplierReturnDetail(raw.debitNoteId) : null,
    openNew ? loadCreate(supplierId, poId, shell.tenant.baseCurrency) : null,
  ]);
  if ((raw.debitNoteId && !detail) || (openNew && !create)) return <Alert variant="destructive">{t("notFound")}</Alert>;

  return (
    <DebitNotesWorkbench
      list={list}
      filters={{ q: raw.q, status: raw.status }}
      canManage={canManage}
      timeZone={shell.tenant.timezone ?? "UTC"}
      create={create}
      detail={detail}
      historySlot={
        // The history read answers for this record type to Tenant Admins only.
        detail && session.role === "tenant_admin" ? (
          <Suspense fallback={<Skeleton className="h-16 w-full" />}>
            <EntityHistoryTab entityType="supplier_return" entityId={detail.id} />
          </Suspense>
        ) : null
      }
    />
  );
}
