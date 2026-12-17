"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

export function InventorySubnav() {
  const t = useTranslations("catalog");
  const pathname = usePathname();
  const items = [
    { href: "/inventory", label: t("inventoryStockTab") },
    { href: "/inventory/ledger", label: t("inventoryLedgerTab") },
  ];
  return (
    <nav aria-label={t("inventoryNav")} className="flex flex-wrap gap-1 border-b pb-2">
      {items.map((item) => {
        const active = item.href === "/inventory" ? pathname === "/inventory" : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            className={cn(
              "inline-flex min-h-11 cursor-pointer items-center rounded-md border px-3 text-sm font-medium transition-colors",
              active ? "border-border bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-muted/60"
            )}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}