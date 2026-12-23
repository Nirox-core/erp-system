import { getTranslations } from "next-intl/server";

import { Skeleton } from "@/components/ui/skeleton";

export default async function DigestsLoading() {
  const t = await getTranslations("common");
  return (
    <div className="space-y-4" aria-busy="true" role="status">
      <span className="sr-only">{t("loading")}</span>
      <Skeleton className="h-12 w-44" />
      <Skeleton className="h-7 w-64 max-w-full" />
      <Skeleton className="h-16 w-full max-w-prose" />
      <div className="grid gap-3 lg:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-48 w-full" />
        ))}
      </div>
    </div>
  );
}
