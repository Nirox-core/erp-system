"use client";

import { PackageOpen } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { formatNumber } from "@/lib/format";
import type { AssociatedItem } from "@/lib/logistics/pick-pack-dto";

/** Boxes, tape and the like that go in the parcel. A reminder only: nothing to scan or tick, and it never holds up packing. */
export function AlsoPack({ items }: { items: readonly AssociatedItem[] }) {
  const t = useTranslations("pickLists.alsoPack");
  const locale = useLocale();
  if (items.length === 0) return null;
  const list = items.map((i) => t("item", { quantity: formatNumber(i.quantityNeeded, locale), name: i.name, sku: i.sku })).join(", ");
  return (
    <div role="note" className="flex items-start gap-3 rounded-md border border-sky-200 bg-sky-50 p-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-200">
      <PackageOpen className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-0.5">
        <p className="break-words font-medium tabular-nums">{t("line", { list })}</p>
        <p className="text-xs">{t("hint")}</p>
      </div>
    </div>
  );
}
