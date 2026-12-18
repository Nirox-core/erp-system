import { getTranslations } from "next-intl/server";

import { Skeleton } from "@/components/ui/skeleton";

export async function RouteLoading() {
  const t = await getTranslations("common");
  return (
    <div className="space-y-4" aria-busy="true" role="status">
      <span className="sr-only">{t("loading")}</span>
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-96 w-full" />
    </div>
  );
}
