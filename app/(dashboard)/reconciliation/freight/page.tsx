import { forbidden } from "next/navigation";
import { z } from "zod";

import { FreightWorkbench } from "@/components/reconciliation/freight-workbench";
import { Alert } from "@/components/ui/alert";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getFreightReport } from "@/lib/reconciliation/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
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
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    q: one(raw.q),
    status: one(raw.status),
    cod: one(raw.cod),
    overchargedOnly: one(raw.overchargedOnly) === "1",
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };

  let report;
  try {
    report = await getFreightReport(filters);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const freightId = one(raw.freightId);
  if (freightId && !z.string().uuid().safeParse(freightId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const selected = freightId ? report.page.rows.find((r) => r.id === freightId) ?? null : null;
  if (freightId && !selected) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const { tenant } = await getShellData();

  return (
    <FreightWorkbench report={report} filters={filters} selected={selected} canManage={can(session.role, "reconciliation.manage")} sandbox={tenant.sandboxMode} />
  );
}