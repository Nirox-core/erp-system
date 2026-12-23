import { listPlatformFailures } from "@/lib/platform/queries";

import { JobsWorkbench } from "@/components/admin/jobs-workbench";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function AdminJobsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const kind = one(raw.kind) ?? "sync_job";
  const filters = {
    kind,
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };
  const list = await listPlatformFailures({ kind: kind as "sync_job" | "webhook" | "notification", page: filters.page, pageSize: filters.pageSize });
  return <JobsWorkbench rows={list.rows} totalRows={list.totalRows} filters={filters} />;
}