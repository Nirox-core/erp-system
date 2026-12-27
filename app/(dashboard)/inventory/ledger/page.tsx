import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { ZodError } from "zod";

import { LedgerWorkbench } from "@/components/inventory/ledger-workbench";
import { Alert } from "@/components/ui/alert";
import { CatalogForbiddenError, listLedgerEntries, listWarehouses } from "@/lib/catalog/queries";
import { ledgerFiltersSchema } from "@/lib/catalog/schemas";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export default async function LedgerPage({ searchParams }: PageProps) {
  const session = await requirePagePermission("inventory.ledger", "/inventory/ledger");
  const t = await getTranslations("catalog");
  const raw = await searchParams;

  let filters;
  let rows;
  try {
    filters = ledgerFiltersSchema.parse({
      productId: pickOne(raw.productId),
      warehouseId: pickOne(raw.warehouseId),
      transferId: pickOne(raw.transferId),
      beforeSeq: pickOne(raw.beforeSeq),
      limit: pickOne(raw.limit),
    });
    rows = await listLedgerEntries(filters);
  } catch (err) {
    if (err instanceof CatalogForbiddenError) forbidden();
    if (err instanceof ZodError) {
      return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
    }
    throw err;
  }

  const [warehouses, { tenant }] = await Promise.all([listWarehouses(), getShellData()]);

  return (
    <LedgerWorkbench
      rows={rows}
      filters={filters}
      warehouses={warehouses}
      canAdjust={can(session.role, "inventory.adjust")}
      timeZone={tenant.timezone ?? "UTC"}
    />
  );
}