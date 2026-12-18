import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { PriceListsWorkbench } from "@/components/crm/price-lists-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getPriceList, listPriceLists } from "@/lib/crm/queries";
import { OrdersForbiddenError, listB2bAccounts } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function PriceListsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("pricelists.view", "/crm/price-lists");
  const t = await getTranslations("crm");
  const raw = await searchParams;
  const listId = optional(raw.list);
  const openNew = optional(raw.new) === "1";
  if (listId && !z.string().uuid().safeParse(listId).success) return <Alert variant="destructive">{t("notFound")}</Alert>;

  let catalog;
  try {
    catalog = await listPriceLists();
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
  const detail = listId && !openNew ? await getPriceList(listId) : null;
  if (listId && !openNew && !detail) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const [accounts, shell] = await Promise.all([
    listB2bAccounts().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return [];
      throw err;
    }),
    getShellData(),
  ]);

  const history = detail ? (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <EntityHistoryTab entityType="price_list" entityId={detail.id} />
    </Suspense>
  ) : null;

  return (
    <PriceListsWorkbench
      lists={catalog.lists}
      detail={detail}
      openNew={openNew}
      featureEnabled={catalog.featureEnabled}
      canManage={can(session.role, "pricelists.manage")}
      canAssign={can(session.role, "crm.assign")}
      accounts={accounts.map((account) => ({
        id: account.id,
        name: account.name,
        priceListId: account.priceListId,
        assignedUserId: account.assignedUserId,
        updatedAt: account.updatedAt,
      }))}
      baseCurrency={shell.tenant.baseCurrency}
      timeZone={shell.tenant.timezone ?? "UTC"}
      historySlot={history}
    />
  );
}
