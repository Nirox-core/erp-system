"use client";

import { ScanBarcode } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Button, type ButtonProps } from "@/components/ui/button";
import type { ActionFailure } from "@/lib/db/errors";

export const packingHref = (orderId: string) => `/logistics/packing?order=${encodeURIComponent(orderId)}`;

/** Refusals that a packing scan solves: the message gets a button to the packing screen. */
export const solvedByPackScan = (failure: Pick<ActionFailure, "error" | "detail">) => failure.error === "pack_mismatch" && failure.detail !== "stock_not_reserved";

/** Opens the packing screen with this order. `number` names the order where several links share the page. */
export function ScanPackLink({ orderId, number, variant = "outline", className }: { orderId: string; number?: string; variant?: ButtonProps["variant"]; className?: string }) {
  const t = useTranslations("orders");
  return (
    <Button variant={variant} className={`min-h-11 cursor-pointer ${className ?? ""}`} asChild>
      <Link href={packingHref(orderId)} prefetch={false} aria-label={number ? t("scanPackFor", { number }) : undefined}>
        <ScanBarcode aria-hidden="true" />
        {t("scanPack")}
      </Link>
    </Button>
  );
}
