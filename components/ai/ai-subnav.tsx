"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/ai", key: "forecast" },
  { href: "/ai/digests", key: "digests" },
  { href: "/ai/usage", key: "usage" },
] as const;
export type AiTab = (typeof TABS)[number]["key"];

/** `tabs` is decided on the server from the session's role; each page checks its own permission again. */
export function AiSubnav({ tabs }: { tabs: AiTab[] }) {
  const t = useTranslations("ai");
  const pathname = usePathname();
  return (
    <nav className="flex flex-wrap gap-2 border-b pb-3" aria-label={t("subnav")}>
      {TABS.filter((tab) => tabs.includes(tab.key)).map((tab) => {
        const active = pathname === tab.href;
        return (
          <Link
            key={tab.href}
            href={tab.href}
            className={cn(
              "inline-flex min-h-11 cursor-pointer items-center rounded-md border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              active ? "border-border bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-accent"
            )}
            aria-current={active ? "page" : undefined}
          >
            {t(`tab.${tab.key}`)}
          </Link>
        );
      })}
    </nav>
  );
}
