import { getTranslations } from "next-intl/server";
import { z } from "zod";

import { PickListsWorkbench } from "@/components/logistics/pick-lists-workbench";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { listWarehouses } from "@/lib/catalog/queries";
import { listOrdersReadyToPick, listPickLists } from "@/lib/logistics/pick-lists";
import { pickListFiltersSchema } from "@/lib/logistics/pick-pack-schemas";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function PickListsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePagePermission("orders.fulfil", "/logistics/pick-lists");
  const raw = await searchParams;
  const filters = pickListFiltersSchema.safeParse({ status: one(raw.status), warehouseId: one(raw.warehouseId), page: one(raw.page), pageSize: one(raw.pageSize) });
  const from = z.guid().optional().safeParse(one(raw.from));
  if (!filters.success || !from.success) {
    const t = await getTranslations("pickLists");
    return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
  }
  const [list, warehouses, shell] = await Promise.all([listPickLists(filters.data), listWarehouses(), getShellData()]);
  const newFrom = one(raw.new) === "1" ? (from.data ?? filters.data.warehouseId ?? warehouses[0]?.id ?? null) : null;
  return (
    <PickListsWorkbench
      list={list}
      status={filters.data.status ?? ""}
      warehouseId={filters.data.warehouseId ?? ""}
      warehouses={warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
      create={newFrom ? { warehouseId: newFrom, ...(await listOrdersReadyToPick(newFrom)) } : null}
      timeZone={shell.tenant.timezone ?? "UTC"}
    />
  );
}
