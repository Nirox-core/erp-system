import type { Metadata } from "next";
import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { SecurityEventsBrowser } from "@/components/security/security-events-browser";
import { AuditLogForbiddenError } from "@/lib/audit/query";
import { firstValues, type RawSearchParams } from "@/lib/filter-input";
import { securityEventFiltersSchema } from "@/lib/platform/schemas";
import { SECURITY_EVENTS_PATH } from "@/lib/security/event-types";
import { listSecurityEvents } from "@/lib/security/events";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("securityEvents");
  return { title: t("title") };
}

export default async function SecurityEventsPage({ searchParams }: { searchParams: Promise<RawSearchParams> }) {
  const filters = securityEventFiltersSchema.parse(firstValues(await searchParams));
  // Owners with their second step only: listSecurityEvents() checks the session and the role before it reads anything.
  const [t, list] = await Promise.all([
    getTranslations("securityEvents"),
    listSecurityEvents(filters).catch((err: unknown) => {
      if (err instanceof AuditLogForbiddenError) forbidden();
      throw err;
    }),
  ]);
  return (
    <section className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </header>
      <SecurityEventsBrowser {...list} filters={filters} basePath={SECURITY_EVENTS_PATH} />
    </section>
  );
}
