import { getTranslations } from "next-intl/server";

import { StockCountsWorkbench } from "@/components/inventory/stock-counts-workbench";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { listBins, listWarehouses } from "@/lib/catalog/queries";
import { listStockCountSessions } from "@/lib/inventory/queries";
import { stockCountFiltersSchema } from "@/lib/inventory/schemas";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function StockCountsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePagePermission("inventory.count", "/inventory/counts");
  const raw = await searchParams;
  const filters = stockCountFiltersSchema.safeParse({ status: one(raw.status), warehouseId: one(raw.warehouseId), page: one(raw.page), pageSize: one(raw.pageSize) });
  if (!filters.success) {
    const t = await getTranslations("stockCounts");
    return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
  }
  const [list, warehouses, shell] = await Promise.all([listStockCountSessions(filters.data), listWarehouses(), getShellData()]);
  const bins = await Promise.all(warehouses.map((w) => listBins(w.id)));
  return (
    <StockCountsWorkbench
      list={list}
      status={filters.data.status ?? ""}
      warehouseId={filters.data.warehouseId ?? ""}
      warehouses={warehouses.map((w, i) => ({ id: w.id, code: w.code, name: w.name, bins: bins[i]!.map((b) => ({ id: b.id, code: b.code })) }))}
      openNew={one(raw.new) === "1"}
      timeZone={shell.tenant.timezone ?? "UTC"}
    />
  );
}
