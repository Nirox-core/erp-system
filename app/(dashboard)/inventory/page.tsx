import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { ZodError } from "zod";

import { StockWorkbench } from "@/components/inventory/stock-workbench";
import { Alert } from "@/components/ui/alert";
import type { ProductDTO } from "@/lib/catalog/dto";
import { CatalogForbiddenError, listBins, listProducts, listStockLevels, listTransfers, listWarehouses } from "@/lib/catalog/queries";
import { stockLevelFiltersSchema } from "@/lib/catalog/schemas";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getBillingOverview } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export default async function InventoryPage({ searchParams }: PageProps) {
  const session = await requirePagePermission("inventory.view", "/inventory");
  const t = await getTranslations("catalog");
  const raw = await searchParams;

  let filters;
  let list;
  let virtualCombos: ProductDTO[] = [];
  try {
    filters = stockLevelFiltersSchema.parse({
      q: pickOne(raw.q),
      warehouseId: pickOne(raw.warehouseId),
      lowStockOnly: pickOne(raw.lowStockOnly),
      page: pickOne(raw.page),
      pageSize: pickOne(raw.pageSize),
    });
    const [stockList, comboList] = await Promise.all([
      listStockLevels(filters),
      listProducts({ kind: "bundle", page: 1, pageSize: 25 }).catch(() => ({
        rows: [],
        total: 0,
        page: 1,
        pageSize: 25,
        meta: { currency: null, weightUnit: "kg" as const, dimensionUnit: "cm" as const, costVisible: false },
      })),
    ]);
    list = stockList;
    virtualCombos = comboList.rows;
  } catch (err) {
    if (err instanceof CatalogForbiddenError) forbidden();
    if (err instanceof ZodError) {
      return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
    }
    throw err;
  }

  const warehouses = await listWarehouses();
  const binsEntries = await Promise.all(
    warehouses.map(async (w) => [w.id, await listBins(w.id, true)] as const)
  );
  const binsByWarehouse = Object.fromEntries(binsEntries);

  const inTransitTransfers = can(session.role, "inventory.ledger")
    ? await listTransfers({ status: "in_transit", limit: 20 })
    : [];

  let warehouseUsage: { used: number; limit: number | null } | null = null;
  if (can(session.role, "locations.manage")) {
    try {
      const billing = await getBillingOverview();
      const wh = billing.usage.find((u) => u.key === "warehouses");
      if (wh) warehouseUsage = { used: wh.used, limit: wh.limit };
    } catch (err) {
      // Show the real count with no limit claim rather than failing the whole page; log for ops.
      console.error("[inventory] billing usage read failed", err);
      warehouseUsage = { used: warehouses.length, limit: null };
    }
  }

  return (
    <StockWorkbench
      list={list}
      virtualCombos={virtualCombos}
      warehouses={warehouses}
      filters={filters}
      canAdjust={can(session.role, "inventory.adjust")}
      canManageLocations={can(session.role, "locations.manage")}
      canReorder={can(session.role, "inventory.settings")}
      canExport={can(session.role, "inventory.export")}
      warehouseUsage={warehouseUsage}
      inTransitTransfers={inTransitTransfers}
      binsByWarehouse={binsByWarehouse}
    />
  );
}