import { getTranslations } from "next-intl/server";

import { Skeleton } from "@/components/ui/skeleton";

export default async function ReconciliationLoading() {
  const t = await getTranslations("common");
  return (
    <div className="space-y-4" aria-busy="true" role="status">
      <span className="sr-only">{t("loading")}</span>
      <Skeleton className="h-6 w-64" />
      <Skeleton className="h-48 w-full" />
    </div>
  );
}