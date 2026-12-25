"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/integrations", match: (p: string) => p === "/integrations", key: "tabConnections" as const },
  {
    href: "/integrations/listings",
    match: (p: string) => p.startsWith("/integrations/listings"),
    key: "tabListings" as const,
  },
  {
    href: "/integrations/stores",
    match: (p: string) => p.startsWith("/integrations/stores"),
    key: "tabStores" as const,
  },
  { href: "/integrations/sync", match: (p: string) => p.startsWith("/integrations/sync"), key: "tabSync" as const },
];

export function IntegrationsSubnav() {
  const t = useTranslations("integrations");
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