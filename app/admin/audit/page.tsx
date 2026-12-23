import { AuditWorkbench } from "@/components/admin/audit-workbench";
import { listPlatformAuditLogs } from "@/lib/platform/queries";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    tenantId: one(raw.tenantId),
    actionPrefix: one(raw.actionPrefix),
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };
  const list = await listPlatformAuditLogs(filters);
  return <AuditWorkbench rows={list.rows} totalRows={list.totalRows} filters={filters} />;
}