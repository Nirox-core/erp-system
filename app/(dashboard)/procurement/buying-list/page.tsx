import { getTranslations } from "next-intl/server";

import { BuyingListWorkbench } from "@/components/procurement/buying-list-workbench";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { getBuyingList } from "@/lib/inventory/queries";
import { buyingListFiltersSchema } from "@/lib/inventory/schemas";
import { listSuppliers } from "@/lib/procurement/queries";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function BuyingListPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requirePagePermission("procurement.buying_list", "/procurement/buying-list");
  const raw = await searchParams;
  const filters = buyingListFiltersSchema.safeParse({ warehouseId: one(raw.warehouseId) });
  if (!filters.success) {
    const t = await getTranslations("buyingList");
    return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
  }
  const canDraft = can(session.role, "procurement.manage");
  const [list, warehouses, suppliers] = await Promise.all([
    getBuyingList(filters.data), // leaves every cost out for roles that may not see them
    listWarehouses(),
    canDraft ? listSuppliers({ pageSize: 100 }) : null,
  ]);
  return (
    <BuyingListWorkbench
      list={list}
      warehouses={warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
      warehouseId={filters.data.warehouseId ?? ""}
      canDraft={canDraft}
      suppliers={(suppliers?.rows ?? []).map((s) => ({ id: s.id, name: s.name }))}
      moreSuppliers={suppliers !== null && suppliers.totalRows > suppliers.rows.length}
    />
  );
}
