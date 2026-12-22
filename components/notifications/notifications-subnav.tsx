"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/settings/notifications", match: (p: string) => p === "/settings/notifications", key: "tabFeed" as const },
  {
    href: "/settings/notifications/preferences",
    match: (p: string) => p.startsWith("/settings/notifications/preferences"),
    key: "tabPreferences" as const,
  },
  {
    href: "/settings/notifications/rules",
    match: (p: string) => p.startsWith("/settings/notifications/rules"),
    key: "tabRules" as const,
    admin: true,
  },
  {
    href: "/settings/notifications/delivery-logs",
    match: (p: string) => p.startsWith("/settings/notifications/delivery-logs"),
    key: "tabDeliveryLogs" as const,
    admin: true,
  },
];

export function NotificationsSubnav({ canManage }: { canManage: boolean }) {
  const t = useTranslations("alerts");
  const pathname = usePathname();
  const tabs = TABS.filter((tab) => !tab.admin || canManage);
  return (
    <nav className="flex flex-wrap gap-2 border-b pb-3" aria-label={t("subnav")}>
      {tabs.map((tab) => {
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