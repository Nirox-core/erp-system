"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

export function InventorySubnav({ canViewLedger, canCount }: { canViewLedger: boolean; canCount: boolean }) {
  const t = useTranslations("catalog");
  const pathname = usePathname();
  const expiring = useSearchParams().has("expiry");
  const items = [
    { href: "/inventory", label: t("inventoryStockTab"), active: pathname === "/inventory" && !expiring },
    { href: "/inventory?expiry=expiring_soon", label: t("inventoryExpiringTab"), active: pathname === "/inventory" && expiring },
    ...(canCount ? [{ href: "/inventory/counts", label: t("inventoryCountsTab"), active: pathname.startsWith("/inventory/counts") }] : []),
    ...(canViewLedger ? [{ href: "/inventory/ledger", label: t("inventoryLedgerTab"), active: pathname.startsWith("/inventory/ledger") }] : []),
  ];
  return (
    <nav aria-label={t("inventoryNav")} className="flex flex-wrap gap-1 border-b pb-2">
      {items.map(({ active, ...item }) => {
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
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