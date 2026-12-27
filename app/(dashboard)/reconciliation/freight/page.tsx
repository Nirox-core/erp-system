import { forbidden } from "next/navigation";
import { z } from "zod";

import { FreightWorkbench } from "@/components/reconciliation/freight-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { FREIGHT_LIST, getFreightRow, getFreightSummary } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { loadList, openDefault } from "@/lib/search/page";
import { getShellData } from "@/lib/tenant/queries";
import { getTranslations } from "next-intl/server";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function FreightPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("reconciliation.view", "/reconciliation/freight");
  const t = await getTranslations("reconciliation");
  const raw = await searchParams;
  await openDefault("reconciliation", "freight", raw, "/reconciliation/freight");
  const [{ list, refused }, summary] = await Promise.all([loadList(FREIGHT_LIST, raw, { role: session.role, lenient: true }), getFreightSummary()]).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  if (refused) return <ListRefused reason={refused} href="/reconciliation/freight" />;

  const freightId = one(raw.freightId);
  if (freightId && !z.guid().safeParse(freightId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const selected = freightId ? await getFreightRow(freightId) : null;
  if (freightId && !selected) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const { tenant } = await getShellData();

  return (
    <FreightWorkbench list={list} summary={summary} selected={selected} canManage={can(session.role, "reconciliation.manage")} sandbox={tenant.sandboxMode} />
  );
}