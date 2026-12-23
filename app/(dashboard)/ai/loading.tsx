import { getTranslations } from "next-intl/server";

import { Skeleton } from "@/components/ui/skeleton";

export default async function ForecastLoading() {
  const t = await getTranslations("common");
  return (
    <div className="space-y-6" aria-busy="true" role="status">
      <span className="sr-only">{t("loading")}</span>
      <Skeleton className="h-7 w-72 max-w-full" />
      <Skeleton className="h-32 w-full" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
      <Skeleton className="h-96 w-full" />
    </div>
  );
}
