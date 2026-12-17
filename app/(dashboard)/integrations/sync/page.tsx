import { forbidden } from "next/navigation";

import { SyncWorkbench } from "@/components/integrations/sync-workbench";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import {
  MarketplaceForbiddenError,
  getSyncHealth,
  listChannelConnections,
  listSyncJobs,
  listSyncLogs,
} from "@/lib/marketplace/queries";
import { syncJobFiltersSchema, syncLogFiltersSchema } from "@/lib/marketplace/schemas";
import { getShellData } from "@/lib/tenant/queries";
import { ZodError } from "zod";
import { getTranslations } from "next-intl/server";
import { Alert } from "@/components/ui/alert";

export const dynamic = "force-dynamic";

type PageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export default async function IntegrationsSyncPage({ searchParams }: PageProps) {
  const session = await requirePagePermission("channels.view", "/integrations/sync");
  const t = await getTranslations("integrations");
  const canManage = can(session.role, "channels.manage");
  const raw = await searchParams;
  const connectionId = pickOne(raw.connectionId);

  try {
    const jobFilters = syncJobFiltersSchema.parse({ connectionId, limit: 50 });
    const logFilters = syncLogFiltersSchema.parse({ connectionId, limit: 50 });
    const [jobs, logs, health, connections, shell] = await Promise.all([
      listSyncJobs(jobFilters).catch((err) => {
        if (err instanceof MarketplaceForbiddenError) return [];
        throw err;
      }),
      listSyncLogs(logFilters).catch((err) => {
        if (err instanceof MarketplaceForbiddenError) return [];
        throw err;
      }),
      getSyncHealth().catch((err) => {
        if (err instanceof MarketplaceForbiddenError) return { queued: 0, running: 0, failed: 0, dead: 0 };
        throw err;
      }),
      listChannelConnections(),
      getShellData(),
    ]);

    if (!canManage && jobs.length === 0 && logs.length === 0) {
      return <Alert>{t("syncReadOnlyDenied")}</Alert>;
    }

    return (
      <SyncWorkbench
        jobs={jobs}
        logs={logs}
        health={health}
        connections={connections}
        canManage={canManage}
        sandboxWorkspace={shell.tenant.sandboxMode}
      />
    );
  } catch (err) {
    if (err instanceof MarketplaceForbiddenError) forbidden();
    if (err instanceof ZodError) return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
    throw err;
  }
}