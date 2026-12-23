import { z } from "zod";

import { TenantsWorkbench } from "@/components/admin/tenants-workbench";
import { Alert } from "@/components/ui/alert";
import { getPlatformTenant, listPlatformTenants } from "@/lib/platform/queries";
import { getTranslations } from "next-intl/server";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function AdminTenantsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await getTranslations("admin");
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    q: one(raw.q),
    state: one(raw.state),
    plan: one(raw.plan),
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };

  const list = await listPlatformTenants(filters);
  const planCodes = [...new Set(list.rows.map((r) => r.planCode).filter((c): c is string => Boolean(c)))].sort();

  const tenantId = one(raw.tenantId);
  if (tenantId && !z.string().uuid().safeParse(tenantId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const tenant = tenantId ? await getPlatformTenant(tenantId) : null;
  if (tenantId && !tenant) return <Alert variant="destructive">{t("notFound")}</Alert>;

  return <TenantsWorkbench rows={list.rows} totalRows={list.totalRows} filters={filters} tenant={tenant} planCodes={planCodes} />;
}