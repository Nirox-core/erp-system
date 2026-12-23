"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/reconciliation", match: (p: string) => p === "/reconciliation", key: "tabOverview" },
  { href: "/reconciliation/settlements", match: (p: string) => p.startsWith("/reconciliation/settlements"), key: "tabSettlements" },
  { href: "/reconciliation/freight", match: (p: string) => p.startsWith("/reconciliation/freight"), key: "tabFreight" },
  { href: "/reconciliation/risk", match: (p: string) => p.startsWith("/reconciliation/risk"), key: "tabRisk" },
] as const;

export function ReconciliationSubnav() {
  const t = useTranslations("reconciliation");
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