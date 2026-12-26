import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";

import { SecurityEventsBrowser } from "@/components/security/security-events-browser";
import { requirePlatformAdmin } from "@/lib/auth/guards";
import { firstValues, type RawSearchParams } from "@/lib/filter-input";
import { listPlatformSecurityEvents } from "@/lib/platform/queries";
import { platformSecurityFiltersSchema } from "@/lib/platform/schemas";

export const dynamic = "force-dynamic";

const PATH = "/admin/security-events";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("securityEvents");
  return { title: t("titlePlatform") };
}

export default async function AdminSecurityEventsPage({ searchParams }: { searchParams: Promise<RawSearchParams> }) {
  await requirePlatformAdmin(PATH);
  const { tenantId, unassigned, ...filters } = platformSecurityFiltersSchema.parse(firstValues(await searchParams));
  const [t, list] = await Promise.all([getTranslations("securityEvents"), listPlatformSecurityEvents({ ...filters, tenantId, unassigned })]);
  return (
    <section className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-xl font-semibold tracking-tight">{t("titlePlatform")}</h2>
        <p className="text-sm text-muted-foreground">{t("subtitlePlatform")}</p>
      </header>
      <SecurityEventsBrowser {...list} filters={filters} basePath={PATH} platform={{ tenantId, unassigned }} />
    </section>
  );
}
