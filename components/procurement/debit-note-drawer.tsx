"use client";

import { FileDown } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { cancelSupplierReturnAction, issueSupplierReturnAction } from "@/app/(dashboard)/procurement/debit-notes/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { toastError } from "@/components/ui/toaster";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import type { SupplierReturnDetail } from "@/lib/procurement/dto";

import { DebitNoteStatusBadge } from "./debit-note-status-badge";

export function DebitNoteDrawer({ detail, canManage, timeZone, historySlot, onClose }: { detail: SupplierReturnDetail; canManage: boolean; timeZone: string; historySlot: React.ReactNode; onClose: () => void }) {
  const t = useTranslations("debitNotes");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<"issue" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The alert can be off screen in a long note.
  const fail = (text: string) => {
    setError(text);
    toastError(text);
  };
  const call = useActionCall(fail);
  // Kept until the note is issued, so a lost reply can't take the stock out twice.
  const issueKey = useRef(newIdempotencyKey());
  const money = (v: string) => formatMoney(v, detail.currency, locale);
  const issued = detail.status === "issued";
  const foreign = detail.baseCurrency !== detail.currency;

  function run(kind: "issue" | "cancel") {
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const ref = { supplierReturnId: detail.id, expectedUpdatedAt: detail.updatedAt };
      const res = await call<{ ok: true; text: string } | Exclude<Awaited<ReturnType<typeof cancelSupplierReturnAction>>, { ok: true }>>(async () => {
        if (kind === "cancel") {
          const r = await cancelSupplierReturnAction(ref);
          return r.ok ? { ok: true, text: t("cancelledNotice") } : r;
        }
        const r = await issueSupplierReturnAction({ ...ref, idempotencyKey: issueKey.current });
        return r.ok ? { ok: true, text: t("issuedNotice", { number: r.data.debitNoteNumber }) } : r;
      });
      setConfirm(null);
      if (!res) return;
      if (!res.ok) {
        fail(message(res));
        if (res.error === "stale") router.refresh();
        return;
      }
      if (kind === "issue") issueKey.current = newIdempotencyKey();
      setNotice(res.text);
      router.refresh();
    });
  }

  const totals: [string, string][] = [
    [t("subtotal"), money(detail.subtotal)],
    [t("tax"), money(detail.taxTotal)],
    [t("grandTotal"), money(detail.grandTotal)],
    ...(foreign ? [[t("baseTotal", { currency: detail.baseCurrency }), formatMoney(detail.baseGrandTotal, detail.baseCurrency, locale)] as [string, string]] : []),
    ...(issued ? [[t("applied"), money(detail.appliedAmount)] as [string, string], [t("credit"), money(detail.creditAmount)] as [string, string]] : []),
  ];

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle className="font-mono tabular-nums">{detail.debitNoteNumber ?? t("draftNumber")}</SheetTitle>
          <SheetDescription>{[detail.supplierName, t(`reason.${detail.reason}`), detail.warehouseCode].filter(Boolean).join(" · ")}</SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <DebitNoteStatusBadge status={detail.status} />
            <span className="text-sm tabular-nums text-muted-foreground">
              {detail.issuedAt ? `${t("issued")} ${formatDate(detail.issuedAt, locale, timeZone)}` : detail.cancelledAt ? t("cancelledOn", { date: formatDate(detail.cancelledAt, locale, timeZone) }) : `${t("created")} ${formatDate(detail.createdAt, locale, timeZone)}`}
            </span>
          </div>
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {notice ? <Alert variant="success" className="tabular-nums">{notice}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            {/* A draft has no number, so it has no document either. */}
            {issued ? (
              <Button variant="outline" className="min-h-11" asChild>
                <a href={`/procurement/debit-notes/${detail.id}/pdf`} target="_blank" rel="noopener">
                  <FileDown className="size-4" aria-hidden="true" />
                  {t("pdf")}
                </a>
              </Button>
            ) : null}
            {detail.purchaseOrderId ? (
              <Button variant="outline" className="min-h-11" asChild>
                <Link href={`/procurement?poId=${detail.purchaseOrderId}`}>{t("openPo")} <span className="font-mono tabular-nums">{detail.poNumber}</span></Link>
              </Button>
            ) : null}
          </div>
          <ul className="divide-y rounded-md border text-sm">
            {detail.lines.map((l) => (
              <li key={l.id} className="space-y-1 px-3 py-2">
                <div className="flex justify-between gap-3">
                  <span className="min-w-0"><span className="break-all font-mono tabular-nums">{l.sku}</span> · {l.name}</span>
                  <span className="shrink-0 tabular-nums">{money(l.lineTotal)}</span>
                </div>
                <p className="text-xs tabular-nums text-muted-foreground">
                  {formatNumber(l.quantity, locale)} × {money(l.unitCost)} · {t("taxRate")} {formatNumber(l.taxRate, locale)} · {t(l.sourceBucket === "damaged" ? "bucketDamaged" : "bucketAvailable")}
                </p>
                {l.batchNumber ? <p className="text-xs tabular-nums text-muted-foreground">{t("batch", { number: l.batchNumber, date: formatDate(l.expiryDate, locale, "UTC") })}</p> : null}
              </li>
            ))}
          </ul>
          <dl className="space-y-1 text-sm tabular-nums">
            {totals.map(([label, value], i) => (
              <div key={label} className={i === 2 ? "flex justify-between gap-3 font-medium" : "flex justify-between gap-3 text-muted-foreground"}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
          {detail.notes ? <p className="whitespace-pre-wrap break-words text-sm">{detail.notes}</p> : null}
          {canManage && detail.status === "draft" ? (
            <div className="space-y-2">
              <Button type="button" className="min-h-11 w-full cursor-pointer" disabled={pending} onClick={() => setConfirm("issue")}>{t("issue")}</Button>
              <Button type="button" variant="outline" className="min-h-11 w-full cursor-pointer" disabled={pending} onClick={() => setConfirm("cancel")}>{t("cancel")}</Button>
            </div>
          ) : null}
          {historySlot}
        </div>
        <Dialog open={confirm !== null} onOpenChange={(next) => { if (!next && !pending) setConfirm(null); }}>
          {confirm ? (
            <DialogContent className="space-y-4 p-5">
              <DialogTitle className="text-base font-semibold">{t(confirm === "issue" ? "issueTitle" : "cancelTitle")}</DialogTitle>
              <DialogDescription className="text-sm text-muted-foreground">{t(confirm === "issue" ? "issueBody" : "cancelBody")}</DialogDescription>
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => setConfirm(null)}>{t("keep")}</Button>
                <Button type="button" variant={confirm === "cancel" ? "destructive" : "default"} className="min-h-11 cursor-pointer" disabled={pending} onClick={() => run(confirm)}>
                  {pending ? tCommon("saving") : t(confirm === "issue" ? "issueConfirm" : "cancelConfirm")}
                </Button>
              </div>
            </DialogContent>
          ) : null}
        </Dialog>
      </SheetContent>
    </Sheet>
  );
}
