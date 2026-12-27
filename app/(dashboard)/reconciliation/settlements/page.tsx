import { forbidden } from "next/navigation";
import { z } from "zod";

import { SettlementsWorkbench } from "@/components/reconciliation/settlements-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getSettlement, listSettlementChannels, SETTLEMENT_LIST } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { loadList, openDefault } from "@/lib/search/page";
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
  await openDefault("reconciliation", "settlements", raw, "/reconciliation/settlements");
  const [{ list, refused }, channels] = await Promise.all([
    loadList(SETTLEMENT_LIST, raw, { role: session.role, lenient: true }), listSettlementChannels(),
  ]).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  if (refused) return <ListRefused reason={refused} href="/reconciliation/settlements" />;

  const settlementId = one(raw.settlementId);
  if (settlementId && !z.guid().safeParse(settlementId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const settlement = settlementId ? await getSettlement(settlementId, { page: Number(one(raw.linePage)) || 1, flaggedOnly: one(raw.flaggedLines) === "1" }) : null;
  if (settlementId && !settlement) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const { tenant } = await getShellData();

  return (
    <SettlementsWorkbench
      list={list}
      channels={channels}
      settlement={settlement}
      flaggedOnly={one(raw.flaggedLines) === "1"}
      canManage={can(session.role, "reconciliation.manage")}
      sandbox={tenant.sandboxMode}
    />
  );
}