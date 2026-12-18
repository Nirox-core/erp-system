"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/crm", match: (path: string) => path === "/crm", key: "tabDirectory" as const },
  { href: "/crm/deals", match: (path: string) => path.startsWith("/crm/deals"), key: "tabDeals" as const },
  { href: "/crm/price-lists", match: (path: string) => path.startsWith("/crm/price-lists"), key: "tabPriceLists" as const },
  { href: "/quotations", match: (path: string) => path.startsWith("/quotations"), key: "tabQuotations" as const },
];

export function CrmSubnav() {
  const t = useTranslations("crm");
  const pathname = usePathname();
  return (
    <nav className="flex flex-wrap gap-2 border-b pb-3" aria-label={t("subnav")}>
      {TABS.map((tab) => {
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
            {t(tab.key)}
          </Link>
        );
      })}
    </nav>
  );
}
