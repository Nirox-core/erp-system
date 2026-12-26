"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { InvoiceDetail } from "@/lib/orders/dto";

/** DETAIL codes of app.marketplace_tax_lines and app.marketplace_document_ingest. */
const REASONS = [
  "tax_regime", "supply_type", "place_of_supply", "buyer_gstin", "seller_gstin", "lines", "quantity", "unit_price", "discount", "taxable_value",
  "tax_rate", "cgst_amount", "sgst_amount", "igst_amount", "line_total", "hsn_sac", "uom", "tax_category", "tax_split", "tax_amount",
  "document_total", "stored_total",
] as const;

/** Marketplace invoices only: whether the channel's tax lines were usable, and why the exports leave the document out. */
export function TaxLinesStatus({ invoice, india }: { invoice: Pick<InvoiceDetail, "taxLinesStatus" | "taxLinesError">; india: boolean }) {
  const t = useTranslations("taxLines");
  const status = invoice.taxLinesStatus;
  if (!status) return null;
  const reason = REASONS.find((r) => r === invoice.taxLinesError);
  return (
    <section aria-label={t("title")} className={`mt-4 space-y-1.5 rounded-md border p-3 text-sm ${status === "verified" ? "" : "border-amber-600/40"}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t("title")}</h3>
        <StatusBadge tone={status === "verified" ? "success" : status === "rejected" ? "danger" : "warning"}>{t(`status.${status}`)}</StatusBadge>
      </div>
      {status === "rejected" ? (
        <p className="break-words text-destructive">{reason ? t(`reason.${reason}`) : t("reason.other", { code: invoice.taxLinesError ?? "—" })}</p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {status === "verified" ? t("included") : `${t(`explain.${status}`)} ${india ? t("leftOutIndia") : t("leftOut")}`}
      </p>
    </section>
  );
}
