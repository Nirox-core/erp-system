"use client";

import { ArrowRight, FileScan, Loader2, TrendingUp } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState } from "react";

import { extractSupplierBillAction } from "@/app/(dashboard)/ai/actions";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { BillDraftDto } from "@/lib/ai/dto";
import { BILL_MAX_BYTES } from "@/lib/ai/schemas";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

import { AiSourceBadges } from "./ai-notes";
import { useOutcomeMessage } from "./use-ai-message";
import type { useAiRequest } from "./use-ai-request";

const BILL_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

export type ScannedPurchase = {
  supplier: { id: string; name: string } | null;
  currency: string;
  notes: string | null;
  lines: { productId: string; sku: string; name: string; supplierSku: string | null; quantity: string; unitPrice: string; taxRate: string }[];
};

/** Lines that matched exactly one catalog SKU. The server's own prefill wins; it is null when no supplier matched. */
function purchaseFrom(bill: BillDraftDto): ScannedPurchase {
  const usable = bill.lines.flatMap((l) => (l.match && !l.unmatchedReason ? [{ line: l, match: l.match }] : []));
  const prefill = new Map(bill.purchaseOrderDraft?.lines.map((l) => [l.productId, l]));
  return {
    supplier: bill.supplier,
    currency: bill.currency,
    notes: bill.purchaseOrderDraft?.notes ?? null,
    lines: usable.map(({ line, match }) => ({
      productId: match.productId, sku: match.sku, name: match.name, supplierSku: prefill.get(match.productId)?.supplierSku ?? null,
      quantity: line.quantity, unitPrice: line.unitPrice, taxRate: line.taxRate ?? "0",
    })),
  };
}

/** Reads a supplier bill into the draft below it. Nothing is saved until the buyer saves the purchase order. */
export function BillScanPanel({ cost, supplierId, request, onApply }: { cost: number; supplierId: string; request: ReturnType<typeof useAiRequest>; onApply: (purchase: ScannedPurchase) => void }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const outcomeMessage = useOutcomeMessage();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bill, setBill] = useState<BillDraftDto | null>(null);
  const [applied, setApplied] = useState(false);
  const { pending, run } = request;

  function pick(next: File | null) {
    setBill(null);
    setApplied(false);
    const problem = !next ? null : next.size === 0 ? "file_empty" : next.size > BILL_MAX_BYTES ? "file_too_large" : next.type && !BILL_TYPES.includes(next.type) ? "file_unsupported_type" : null;
    setError(problem ? t(`problem.${problem}`) : null);
    setFile(problem ? null : next);
    if (problem && input.current) input.current.value = "";
  }

  async function scan() {
    if (!file) return;
    setError(null);
    setApplied(false);
    const outcome = await run("bill", { name: file.name, size: file.size, modified: file.lastModified, supplierId }, (requestKey) => {
      const form = new FormData();
      form.set("file", file);
      form.set("requestKey", requestKey);
      if (supplierId) form.set("supplierId", supplierId);
      return extractSupplierBillAction(form);
    });
    if (!outcome) return;
    if (outcome.kind !== "ok") return setError(outcomeMessage(outcome));
    setBill(outcome.data);
  }

  const purchase = bill ? purchaseFrom(bill) : null;
  return (
    <section className="space-y-3 rounded-lg border p-3" aria-busy={pending}>
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium tabular-nums">{t("bill.title", { credits: cost })}</h3>
        <p className="text-xs text-muted-foreground">{t("bill.hint")}</p>
      </div>
      <fieldset disabled={pending} className="min-w-0 space-y-2">
        <Label htmlFor="bill-file">{t("bill.file")}</Label>
        <Input id="bill-file" ref={input} type="file" accept={BILL_TYPES.join(",")} className="h-auto min-h-11 cursor-pointer py-2" onChange={(e) => pick(e.target.files?.[0] ?? null)} />
        <Button type="button" variant="outline" className="min-h-11 w-full tabular-nums" disabled={!file || pending} onClick={() => void scan()}>
          {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <FileScan aria-hidden="true" />}
          {pending ? t("bill.scanning") : t("bill.scan", { credits: cost })}
        </Button>
      </fieldset>
      {error ? <Alert variant="destructive">{error}</Alert> : null}

      {bill && purchase ? (
        <div className="space-y-3 border-t pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-medium">{t("bill.found")}</h4>
            <AiSourceBadges sandbox={bill.sandbox} computed={false} />
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
            <Detail label={t("bill.from")} value={bill.supplier?.name ?? bill.extraction.supplierName ?? "—"} />
            <Detail label={t("bill.number")} value={bill.extraction.invoiceNumber ?? "—"} />
            <Detail label={t("bill.date")} value={formatDate(bill.extraction.invoiceDate, locale, "UTC")} />
            <Detail label={t("bill.taxId")} value={bill.extraction.supplierTaxId ?? "—"} />
            <Detail label={t("bill.linesTotal")} value={formatMoney(bill.linesTotal, bill.currency, locale)} />
            <Detail label={t("bill.grandTotal")} value={formatMoney(bill.extraction.grandTotal, bill.currency, locale)} />
          </dl>
          {bill.warnings.length > 0 ? (
            <ul className="list-disc space-y-1 rounded-md border border-amber-600/40 py-2 pl-7 pr-3 text-xs text-amber-800 dark:text-amber-300">
              {bill.warnings.map((w) => (
                <li key={w}>{t(`bill.warning.${w}`, { currency: bill.currency })}</li>
              ))}
            </ul>
          ) : null}
          <ul className="space-y-2">
            {bill.lines.map((line) => (
              <BillLine key={line.lineNo} line={line} currency={bill.currency} />
            ))}
          </ul>
          {bill.receivingDraft ? (
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs tabular-nums">
              {t("bill.alreadyOrdered", { number: bill.receivingDraft.poNumber })}{" "}
              <Link href={`/procurement?poId=${bill.receivingDraft.purchaseOrderId}`} className="inline-flex min-h-11 items-center font-medium underline underline-offset-2">{t("bill.openOrder")}</Link>
            </p>
          ) : null}
          <Button type="button" className="min-h-11 w-full tabular-nums" disabled={pending || purchase.lines.length === 0} onClick={() => {
            onApply(purchase);
            setApplied(true);
          }}>
            {t("bill.apply", { count: purchase.lines.length })}
          </Button>
          <p className="text-xs text-muted-foreground" role={applied ? "status" : undefined}>
            {purchase.lines.length === 0 ? t("bill.nothingToApply") : applied ? t(purchase.supplier ? "bill.applied" : "bill.appliedPickSupplier") : t("bill.applyHint")}
          </p>
        </div>
      ) : null}
    </section>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-medium tabular-nums" title={value}>{value}</dd>
    </div>
  );
}

function BillLine({ line, currency }: { line: BillDraftDto["lines"][number]; currency: string }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const skipped = !line.match || line.unmatchedReason !== null;
  return (
    <li className={cn("space-y-1.5 rounded-md border p-2.5 text-xs", line.priceIncrease && "border-amber-600/50 bg-amber-500/5")}>
      <div className="flex items-start justify-between gap-3">
        <span className="min-w-0">
          <span className="block break-words">{line.description}</span>
          {line.match ? <span className="block font-mono tabular-nums text-muted-foreground">{line.match.sku}</span> : null}
        </span>
        <span className="shrink-0 text-right tabular-nums">
          <span className="block font-medium">{formatMoney(line.lineTotal, currency, locale)}</span>
          <span className="block text-muted-foreground">
            {formatNumber(line.quantity, locale)} × {formatMoney(line.unitPrice, currency, locale)}
          </span>
        </span>
      </div>
      {skipped || line.match?.needsReview ? (
        <StatusBadge tone={skipped ? "neutral" : "warning"}>{skipped ? t(`bill.skipped.${line.unmatchedReason ?? "no_match"}`) : t("bill.checkMatch")}</StatusBadge>
      ) : null}
      {line.priceChecks.filter((c) => c.direction !== "same").map((c) => (
        <p key={c.against} className={cn("flex flex-wrap items-center gap-x-1.5 tabular-nums", c.direction === "increase" ? "font-medium text-amber-800 dark:text-amber-300" : "text-muted-foreground")}>
          {c.direction === "increase" ? <TrendingUp className="size-3.5" aria-hidden="true" /> : null}
          <span>{t(`bill.against.${c.against}`)}</span>
          <span>{formatMoney(c.previous, currency, locale)}</span>
          <ArrowRight className="size-3" aria-hidden="true" />
          <span className="sr-only">{t("bill.nowPrice")}</span>
          <span>{formatMoney(line.unitPrice, currency, locale)}</span>
          {c.changePct !== null ? <span>({c.direction === "increase" ? "+" : ""}{formatNumber(c.changePct, locale)}%)</span> : null}
          {c.significant ? <StatusBadge tone="warning">{t("bill.bigIncrease")}</StatusBadge> : null}
        </p>
      ))}
    </li>
  );
}
