import { forbidden } from "next/navigation";
import { z } from "zod";

import { SettlementsWorkbench } from "@/components/reconciliation/settlements-workbench";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getSettlement, listSettlements } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";
import { getTranslations } from "next-intl/server";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function SettlementsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("reconciliation.view", "/reconciliation/settlements");
  const t = await getTranslations("reconciliation");
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    status: one(raw.status),
    channel: one(raw.channel),
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };

  let list;
  try {
    list = await listSettlements(filters);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const settlementId = one(raw.settlementId);
  if (settlementId && !z.string().uuid().safeParse(settlementId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const settlement = settlementId ? await getSettlement(settlementId, { page: Number(one(raw.linePage)) || 1, flaggedOnly: one(raw.flagged) === "1" }) : null;
  if (settlementId && !settlement) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const { tenant } = await getShellData();

  return (
    <SettlementsWorkbench
      rows={list.rows}
      totalRows={list.totalRows}
      filters={filters}
      settlement={settlement}
      flaggedOnly={one(raw.flagged) === "1"}
      canManage={can(session.role, "reconciliation.manage")}
      sandbox={tenant.sandboxMode}
    />
  );
}