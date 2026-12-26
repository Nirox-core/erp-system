import { getTranslations } from "next-intl/server";

import { Skeleton } from "@/components/ui/skeleton";

/** Same shape as SecurityEventsBrowser, so nothing jumps when the events arrive. */
export async function SecurityEventsSkeleton({ platform = false }: { platform?: boolean }) {
  const t = await getTranslations("common");
  return (
    <div className="space-y-6" aria-busy="true" role="status">
      <span className="sr-only">{t("loading")}</span>
      <div className="space-y-2">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
        {Array.from({ length: 7 }, (_, i) => (
          <Skeleton key={i} className="h-24 max-sm:last:col-span-2" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-16" />
        ))}
        {platform ? <Skeleton className="col-span-full h-28 lg:h-16" /> : null}
        <Skeleton className="col-span-full h-11 w-32" />
      </div>
      <Skeleton className="h-96 w-full" />
    </div>
  );
}
