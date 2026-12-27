import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { SuppliersWorkbench } from "@/components/procurement/suppliers-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getSupplier, listSupplierCurrencies, SUPPLIER_LIST } from "@/lib/procurement/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { loadList, openDefault } from "@/lib/search/page";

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
  await openDefault("suppliers", "main", raw, "/procurement/suppliers");
  const [{ list, refused }, currencies] = await Promise.all([loadList(SUPPLIER_LIST, raw, { role: session.role, lenient: true }), listSupplierCurrencies()]).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  if (refused) return <ListRefused reason={refused} href="/procurement/suppliers" />;

  const supplierId = one(raw.supplierId);
  if (supplierId && !z.guid().safeParse(supplierId).success) {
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
      list={list}
      currencies={currencies}
      supplier={supplier}
      canManage={can(session.role, "procurement.manage")}
      historySlot={historySlot}
    />
  );
}