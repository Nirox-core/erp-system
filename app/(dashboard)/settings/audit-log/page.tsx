import { ZodError } from "zod";

import { AuditLogBrowser } from "@/components/audit/audit-log-browser";
import {
  AuditLogForbiddenError,
  listAuditLogs,
  parseAuditFilters,
} from "@/lib/audit/query";
import { getServerSessionContext } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function AuditLogPage({ searchParams }: PageProps) {
  const session = await getServerSessionContext();
  if (!session.userId || !session.tenantId || !session.role) {
    return (
      <main className="mx-auto max-w-5xl p-4 sm:p-8">
        <h1 className="text-xl font-semibold">Action log</h1>
        <p className="mt-2 text-sm text-muted-foreground" role="alert">
          403. You do not have access to the action log.
        </p>
      </main>
    );
  }
  if (session.role !== "tenant_admin" && session.role !== "operations_manager") {
    return (
      <main className="mx-auto max-w-5xl p-4 sm:p-8">
        <h1 className="text-xl font-semibold">Action log</h1>
        <p className="mt-2 text-sm text-muted-foreground" role="alert">
          403. You do not have access to the action log.
        </p>
      </main>
    );
  }

  let rows;
  let filters;
  try {
    filters = parseAuditFilters(await searchParams);
    rows = await listAuditLogs(filters);
  } catch (err) {
    if (err instanceof AuditLogForbiddenError) {
      return (
        <main className="mx-auto max-w-5xl p-4 sm:p-8">
          <h1 className="text-xl font-semibold">Action log</h1>
          <p className="mt-2 text-sm text-muted-foreground" role="alert">
            403. You do not have access to the action log.
          </p>
        </main>
      );
    }
    if (err instanceof ZodError) {
      return (
        <main className="mx-auto max-w-5xl p-4 sm:p-8">
          <h1 className="text-xl font-semibold">Action log</h1>
          <p className="mt-2 text-sm text-muted-foreground" role="alert">
            Those filters are not valid. Check the date, actor id, and status.
          </p>
        </main>
      );
    }
    throw err;
  }

  return (
    <main className="mx-auto max-w-5xl space-y-4 p-4 sm:p-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Action log</h1>
        <p className="text-sm text-muted-foreground">
          Tenant changes recorded for this workspace. Secrets are stored masked.
        </p>
      </header>
      <AuditLogBrowser
        rows={rows}
        canExport={session.role === "tenant_admin"}
        filters={filters}
        capped={rows.length === 200}
      />
    </main>
  );
}
