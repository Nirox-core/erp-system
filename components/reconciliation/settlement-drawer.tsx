"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { reviewSettlementAction } from "@/app/(dashboard)/reconciliation/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { formatMoney } from "@/lib/format";
import type { SettlementDetail } from "@/lib/reconciliation/dto";
import { SETTLEMENT_STATUSES } from "@/lib/reconciliation/schemas";

export function SettlementDrawer({
  settlement,
  canManage,
  flaggedOnly,
  onClose,
}: {
  settlement: SettlementDetail;
  canManage: boolean;
  flaggedOnly: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("reconciliation");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const tChannel = useTranslations("channels");
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const { lines } = settlement;
  const linePages = Math.max(1, Math.ceil(lines.totalRows / lines.pageSize));
  function showLines(linePage: number, onlyFlagged: boolean) {
    const next = new URLSearchParams(searchParams.toString());
    next.set("linePage", String(linePage));
    if (onlyFlagged) next.set("flaggedLines", "1");
    else next.delete("flaggedLines");
    router.push(`/reconciliation/settlements?${next.toString()}`, { scroll: false });
  }

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function onReview(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const fd = new FormData(event.currentTarget);
    setError(null);
    startTransition(async () => {
      const result = await reviewSettlementAction({
        settlementId: settlement.id,
        status: String(fd.get("status")) as (typeof SETTLEMENT_STATUSES)[number],
        actualPayout: String(fd.get("actualPayout") ?? "") || null,
        note: String(fd.get("note") ?? "") || null,
        expectedUpdatedAt: settlement.updatedAt,
      });
      if (!result.ok) fail(result);
      else router.refresh();
    });
  }

  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-xl">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle className="font-mono tabular-nums">{settlement.settlementRef}</SheetTitle>
          <SheetDescription>
            {tChannel.has(settlement.channel as "amazon") ? tChannel(settlement.channel as "amazon") : settlement.channel} · <StatusBadge tone="info">{t(`settlementStatus.${settlement.status}` as "settlementStatus.open")}</StatusBadge>
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          <dl className="grid grid-cols-2 gap-2 text-sm tabular-nums">
            <div>
              <dt className="text-muted-foreground">{t("expectedPayout")}</dt>
              <dd>{formatMoney(settlement.totals.expectedPayout, settlement.currency, locale)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("actualPayout")}</dt>
              <dd>{settlement.totals.actualPayout ? formatMoney(settlement.totals.actualPayout, settlement.currency, locale) : tCommon("notAvailable")}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("variance")}</dt>
              <dd>{settlement.totals.payoutVariance ? formatMoney(settlement.totals.payoutVariance, settlement.currency, locale) : tCommon("notAvailable")}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("flagged")}</dt>
              <dd>{settlement.flaggedCount}</dd>
            </div>
          </dl>
          <Button type="button" variant="outline" className="min-h-11" asChild>
            {/* A plain anchor: next/link would prefetch the export, which writes an action-log row. */}
            <a href={`/reconciliation/settlements/${settlement.id}/export`} download>
              {t("exportCsv")}
            </a>
          </Button>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" className="size-4" checked={flaggedOnly} onChange={(e) => showLines(1, e.target.checked)} />
            {t("flaggedOnly")}
          </label>
          <div className="max-h-64 overflow-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>#</TableHead>
                  <TableHead>{t("orderId")}</TableHead>
                  <TableHead className="text-right">{t("net")}</TableHead>
                  <TableHead>{t("flags")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {settlement.lines.rows.map((line) => (
                  <TableRow key={line.lineNo}>
                    <TableCell className="tabular-nums">{line.lineNo}</TableCell>
                    <TableCell className="font-mono text-xs">{line.externalOrderId ?? tCommon("notAvailable")}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatMoney(line.netAmount, settlement.currency, locale)}</TableCell>
                    <TableCell className="text-xs">{line.flags.length ? line.flags.map((f) => t(`settlementFlag.${f}` as "settlementFlag.order_not_found")).join(", ") : "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {linePages > 1 ? (
            <div className="flex items-center justify-end gap-2 text-sm">
              <Button type="button" variant="outline" className="min-h-11" disabled={lines.page <= 1} onClick={() => showLines(lines.page - 1, flaggedOnly)}>
                {t("prevPage")}
              </Button>
              <span className="tabular-nums">{t("pageOf", { page: lines.page, total: linePages })}</span>
              <Button type="button" variant="outline" className="min-h-11" disabled={lines.page >= linePages} onClick={() => showLines(lines.page + 1, flaggedOnly)}>
                {t("nextPage")}
              </Button>
            </div>
          ) : null}
          {canManage ? (
            <form className="space-y-3 border-t pt-4" onSubmit={onReview}>
              <h3 className="text-sm font-medium">{t("reviewSettlement")}</h3>
              <div className="space-y-1">
                <Label htmlFor="stl-review-status">{t("statusLabel")}</Label>
                <NativeSelect id="stl-review-status" name="status" className="min-h-11" defaultValue={settlement.status}>
                  {SETTLEMENT_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {t(`settlementStatus.${s}` as "settlementStatus.open")}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor="stl-actual">{t("actualPayout")}</Label>
                <Input id="stl-actual" name="actualPayout" className="min-h-11 tabular-nums" defaultValue={settlement.totals.actualPayout ?? ""} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="stl-note">{t("reviewNote")}</Label>
                <Textarea id="stl-note" name="note" rows={2} defaultValue={settlement.reviewNote ?? ""} />
              </div>
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {t("saveReview")}
              </Button>
            </form>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}