import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { ZodError } from "zod";

import { AuditLogBrowser } from "@/components/audit/audit-log-browser";
import { Alert } from "@/components/ui/alert";
import {
  AuditLogForbiddenError,
  listAuditLogs,
  parseAuditFilters,
} from "@/lib/audit/query";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function AuditLogPage({ searchParams }: PageProps) {
  // sales_rep / viewer / warehouse_staff: denial is logged, then HTTP 403.
  const session = await requirePagePermission("audit.read", "/settings/audit-log");
  const t = await getTranslations("audit");

  const header = (
    <header className="space-y-1">
      <h1 className="text-base font-semibold">{t("title")}</h1>
      <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
    </header>
  );

  let rows;
  let filters;
  try {
    filters = parseAuditFilters(await searchParams);
    rows = await listAuditLogs(filters);
  } catch (err) {
    // Defense in depth: the query layer re-checks the role against the DB-derived session.
    if (err instanceof AuditLogForbiddenError) forbidden();
    if (err instanceof ZodError) {
      return (
        <section className="space-y-4">
          {header}
          <Alert variant="destructive">{t("invalidFilters")}</Alert>
        </section>
      );
    }
    throw err;
  }

  const { tenant } = await getShellData();

  return (
    <section className="space-y-4">
      {header}
      <AuditLogBrowser
        rows={rows}
        canExport={can(session.role, "audit.export")}
        filters={filters}
        capped={rows.length === 200}
        timeZone={tenant.timezone ?? "UTC"}
      />
    </section>
  );
}
