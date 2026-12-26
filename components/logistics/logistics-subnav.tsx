"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

type Tab = { href: string; match: (p: string) => boolean; key: string };

const ALL_TABS: { tab: Tab; needsDispatch?: boolean; needsRto?: boolean; needsFulfil?: boolean }[] = [
  { tab: { href: "/logistics", match: (p) => p === "/logistics", key: "tabShipments" } },
  { tab: { href: "/logistics/pick-lists", match: (p) => p.startsWith("/logistics/pick-lists"), key: "tabPickLists" }, needsFulfil: true },
  { tab: { href: "/logistics/packing", match: (p) => p.startsWith("/logistics/packing"), key: "tabPacking" }, needsFulfil: true },
  { tab: { href: "/logistics/couriers", match: (p) => p.startsWith("/logistics/couriers"), key: "tabCouriers" }, needsDispatch: true },
  { tab: { href: "/logistics/rules", match: (p) => p.startsWith("/logistics/rules"), key: "tabRules" }, needsDispatch: true },
  { tab: { href: "/logistics/manifests", match: (p) => p.startsWith("/logistics/manifests"), key: "tabManifests" }, needsDispatch: true },
  { tab: { href: "/logistics/ndr", match: (p) => p.startsWith("/logistics/ndr"), key: "tabNdr" }, needsDispatch: true },
  { tab: { href: "/logistics/rto", match: (p) => p.startsWith("/logistics/rto"), key: "tabRto" }, needsRto: true },
];

export function LogisticsSubnav({
  canDispatch,
  canRto,
  canFulfil,
}: {
  canDispatch: boolean;
  canRto: boolean;
  canFulfil: boolean;
}) {
  const t = useTranslations("logistics");
  const pathname = usePathname();
  const tabs = ALL_TABS.filter((row) => {
    if (row.needsDispatch && !canDispatch) return false;
    if (row.needsRto && !canRto) return false;
    if (row.needsFulfil && !canFulfil) return false;
    return true;
  });
  return (
    <nav className="flex flex-wrap gap-2 border-b pb-3" aria-label={t("subnav")}>
      {tabs.map(({ tab }) => {
        const active = tab.match(pathname);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={cn(
              "inline-flex min-h-11 cursor-pointer items-center rounded-md border px-3 text-sm font-medium transition-colors",
              active ? "border-border bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-accent"
            )}
            aria-current={active ? "page" : undefined}
          >
            {t(tab.key as "tabShipments")}
          </Link>
        );
      })}
    </nav>
  );
}