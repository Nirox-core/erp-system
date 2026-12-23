import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { SuppliersWorkbench } from "@/components/procurement/suppliers-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getSupplier, listSuppliers } from "@/lib/procurement/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function SuppliersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("procurement.view", "/procurement/suppliers");
  const t = await getTranslations("procurement");
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    q: one(raw.q),
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };

  let list;
  try {
    list = await listSuppliers(filters);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const supplierId = one(raw.supplierId);
  if (supplierId && !z.string().uuid().safeParse(supplierId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const supplier = supplierId ? await getSupplier(supplierId) : null;
  if (supplierId && !supplier) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const historySlot = supplier ? (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <EntityHistoryTab entityType="supplier" entityId={supplier.id} />
    </Suspense>
  ) : null;

  return (
    <SuppliersWorkbench
      rows={list.rows}
      totalRows={list.totalRows}
      filters={filters}
      supplier={supplier}
      canManage={can(session.role, "procurement.manage")}
      historySlot={historySlot}
    />
  );
}