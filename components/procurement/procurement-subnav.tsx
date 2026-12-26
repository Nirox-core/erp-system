"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/procurement", match: (p: string) => p === "/procurement", key: "tabOrders" },
  { href: "/procurement/buying-list", match: (p: string) => p.startsWith("/procurement/buying-list"), key: "tabBuyingList" },
  { href: "/procurement/suppliers", match: (p: string) => p.startsWith("/procurement/suppliers"), key: "tabSuppliers" },
  { href: "/procurement/debit-notes", match: (p: string) => p.startsWith("/procurement/debit-notes"), key: "tabDebitNotes" },
] as const;

export function ProcurementSubnav({ canViewSuppliers }: { canViewSuppliers: boolean }) {
  const t = useTranslations("procurement");
  const pathname = usePathname();
  const tabs = TABS.filter((tab) => (tab.key !== "tabSuppliers" && tab.key !== "tabDebitNotes") || canViewSuppliers);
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