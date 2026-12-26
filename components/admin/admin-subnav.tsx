"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/admin", match: (p: string) => p === "/admin", key: "tabOverview" },
  { href: "/admin/tenants", match: (p: string) => p.startsWith("/admin/tenants"), key: "tabTenants" },
  { href: "/admin/jobs", match: (p: string) => p.startsWith("/admin/jobs"), key: "tabJobs" },
  { href: "/admin/flags", match: (p: string) => p.startsWith("/admin/flags"), key: "tabFlags" },
  { href: "/admin/audit", match: (p: string) => p.startsWith("/admin/audit"), key: "tabAudit" },
  { href: "/admin/security-events", match: (p: string) => p.startsWith("/admin/security-events"), key: "tabSecurityEvents" },
] as const;

export function AdminSubnav() {
  const t = useTranslations("admin");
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