import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { z } from "zod";

import { ForecastWorkbench } from "@/components/ai/forecast-workbench";
import { Alert } from "@/components/ui/alert";
import { getForecastRun, listForecastRuns } from "@/lib/ai/queries";
import { AI_CREDIT_COST } from "@/lib/ai/runtime";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export default async function ForecastPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requirePagePermission("ai.forecast", "/ai");
  const t = await getTranslations("ai");
  const { run: raw } = await searchParams;
  const requested = (Array.isArray(raw) ? raw[0] : raw) || undefined;
  if (requested && !z.string().uuid().safeParse(requested).success) return <Alert variant="destructive">{t("forecast.runNotFound")}</Alert>;

  const canCreatePo = can(session.role, "procurement.manage");
  try {
    const runs = await listForecastRuns();
    const id = requested ?? runs[0]?.id;
    const [run, warehouses, shell] = await Promise.all([id ? getForecastRun(id) : null, canCreatePo ? listWarehouses() : [], getShellData()]);
    if (requested && !run) return <Alert variant="destructive">{t("forecast.runNotFound")}</Alert>;
    return (
      <ForecastWorkbench
        runs={runs}
        run={run}
        credits={AI_CREDIT_COST.forecast}
        canCreatePo={canCreatePo}
        warehouses={warehouses}
        timeZone={shell.tenant.timezone}
        sandboxMode={shell.tenant.sandboxMode}
      />
    );
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
}
