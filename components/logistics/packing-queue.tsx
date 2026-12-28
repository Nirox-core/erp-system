"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { AlsoPack } from "@/components/logistics/also-pack";
import { OrderLabelPanel } from "@/components/logistics/order-label-panel";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDateTime, formatNumber } from "@/lib/format";
import { BULK_PRINT_MAX, parseSkippedOrdersHeader } from "@/lib/logistics/crop-ui";
import type { OrderLabelView } from "@/lib/logistics/label-dto";
import type { LabelStatus } from "@/lib/logistics/label-status";
import type { PackingQueuePage } from "@/lib/logistics/packing-queue-dto";
import { channelKey } from "@/lib/i18n-keys";

function statusTone(status: LabelStatus): "warning" | "info" | "success" {
  if (status === "printed") return "success";
  if (status === "ready") return "info";
  return "warning";
}

function slaTone(dispatchBy: string | null, nowMs: number): "danger" | "warning" | null {
  if (!dispatchBy) return null;
  const due = Date.parse(dispatchBy);
  if (!Number.isFinite(due)) return null;
  if (due < nowMs) return "danger";
  if (due - nowMs <= 4 * 60 * 60 * 1000) return "warning";
  return null;
}

async function downloadPdf(response: Response, filename: string) {
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function packingHref(q: string, page: number): string {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (page > 1) params.set("page", String(page));
  const qs = params.toString();
  return qs ? `/logistics/packing?${qs}` : "/logistics/packing";
}

export function PackingQueue({
  queue,
  nowMs,
  timeZone,
}: {
  queue: PackingQueuePage;
  nowMs: number;
  timeZone: string;
}) {
  const t = useTranslations("logistics.packingQueue");
  const tLabels = useTranslations("logistics.labels");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adjustId, setAdjustId] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const items = queue.items;
  const byId = useMemo(() => new Map(items.map((item) => [item.orderId, item])), [items]);
  const lastPage = Math.max(1, Math.ceil(queue.total / queue.pageSize) || 1);
  const from = queue.total === 0 ? 0 : (queue.page - 1) * queue.pageSize + 1;
  const to = Math.min(queue.total, queue.page * queue.pageSize);

  function toggle(orderId: string, on: boolean) {
    setError(null);
    setSelected((current) => {
      if (on) {
        if (current.includes(orderId)) return current;
        if (current.length >= BULK_PRINT_MAX) {
          setError(tLabels("tooMany"));
          return current;
        }
        return [...current, orderId];
      }
      return current.filter((id) => id !== orderId);
    });
  }

  function printOne(orderId: string, kind: "cropped" | "original" | "item-sheet") {
    window.open(`/logistics/labels/${orderId}?kind=${kind}`, "_blank", "noopener,noreferrer");
    startTransition(() => router.refresh());
  }

  function bulkPrint(mode: "labels_only" | "labels_and_sheets") {
    if (selected.length === 0) return;
    if (selected.length > BULK_PRINT_MAX) {
      setError(tLabels("tooMany"));
      return;
    }
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const response = await fetch("/logistics/labels/bulk-print", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderIds: selected, mode }),
      });
      if (!response.ok) {
        const code = (await response.text()).trim();
        setError(code === "too_many" ? tLabels("tooMany") : code === "none_printable" ? tLabels("nonePrintable") : t("printFailed"));
        return;
      }
      await downloadPdf(response, "packing-labels.pdf");
      const skippedIds = parseSkippedOrdersHeader(response.headers.get("x-skipped-orders"));
      if (skippedIds.length > 0) {
        const names = skippedIds.map((id) => byId.get(id)?.orderNumber ?? id).join(", ");
        setNotice(t("skippedNamed", { orders: names }));
      } else {
        setNotice(t("printed"));
      }
      setSelected([]);
      router.refresh();
    });
  }

  return (
    <section aria-labelledby="packing-queue-title" className="space-y-4">
      <header className="space-y-1">
        <h1 id="packing-queue-title" className="text-base font-semibold">
          {t("title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </header>
      <form action="/logistics/packing" method="get" className="flex flex-wrap items-end gap-2">
        <div className="min-w-[12rem] flex-1 space-y-1">
          <Label htmlFor="packing-q">{t("search")}</Label>
          <Input id="packing-q" name="q" defaultValue={queue.q} maxLength={80} className="min-h-11" placeholder={t("searchHint")} />
        </div>
        <Button type="submit" className="min-h-11">
          {t("search")}
        </Button>
      </form>
      {queue.total > 0 ? (
        <p className="text-sm tabular-nums text-muted-foreground">{t("showing", { from, to, total: queue.total })}</p>
      ) : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {selected.length > 0 ? (
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-md border bg-background p-3">
          <p className="text-sm tabular-nums">{t("selected", { count: selected.length })}</p>
          <Button type="button" className="min-h-11" disabled={pending} onClick={() => bulkPrint("labels_only")}>
            {t("printLabelsOnly")}
          </Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => bulkPrint("labels_and_sheets")}>
            {t("printLabelsAndSheets")}
          </Button>
        </div>
      ) : null}
      {items.length === 0 ? <p className="text-sm text-muted-foreground">{queue.q ? t("emptySearch") : t("empty")}</p> : null}
      <ul className="space-y-3">
        {items.map((item) => {
          const sla = slaTone(item.dispatchBy, nowMs);
          const labelView: OrderLabelView = {
            status: item.labelStatus,
            preset: item.labelPreset,
            cropBox: item.cropBox,
            printCount: item.printCount,
            printedAt: item.printedAt,
          };
          return (
            <li key={item.orderId} className="space-y-3 rounded-md border p-3">
              <div className="flex flex-wrap items-start gap-3">
                <label className="flex min-h-11 min-w-11 items-center justify-center">
                  <input
                    type="checkbox"
                    className="size-5"
                    checked={selectedSet.has(item.orderId)}
                    aria-label={t("select", { number: item.orderNumber })}
                    onChange={(e) => toggle(item.orderId, e.target.checked)}
                  />
                </label>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="break-all font-mono text-sm tabular-nums">{item.orderNumber}</p>
                  <p className="text-xs text-muted-foreground">
                    <StatusBadge tone="neutral">{item.storeName || tChannels(channelKey(item.channel))}</StatusBadge>
                  </p>
                  <p className={`text-sm tabular-nums ${sla === "danger" ? "text-destructive" : sla === "warning" ? "text-amber-800 dark:text-amber-300" : ""}`}>
                    {item.dispatchBy ? t("dispatchBy", { when: formatDateTime(item.dispatchBy, locale, timeZone) }) : t("noDeadline")}
                  </p>
                </div>
                <StatusBadge tone={statusTone(item.labelStatus)}>{tLabels(item.labelStatus)}</StatusBadge>
              </div>
              <ul className="space-y-2">
                {item.items.map((line) => (
                  <li key={line.sku} className="flex items-center gap-3">
                    {line.thumbnailUrl ? (
                      // Signed product image URLs are allowed by img-src.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={line.thumbnailUrl} alt="" className="size-11 rounded-md border object-cover" />
                    ) : (
                      <span className="size-11 rounded-md border bg-muted" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="break-all font-mono text-sm tabular-nums">{line.sku}</p>
                      <p className="truncate text-sm">{line.name}</p>
                      {line.binCode ? <p className="text-xs tabular-nums text-muted-foreground">{t("bin", { code: line.binCode })}</p> : null}
                    </div>
                    <p className="text-sm tabular-nums">{formatNumber(line.quantity, locale)}</p>
                  </li>
                ))}
              </ul>
              <AlsoPack items={item.associated.map((row) => ({ productId: row.sku, sku: row.sku, name: row.name, uom: "", quantityNeeded: row.quantity }))} />
              <div className="flex flex-wrap gap-2">
                {item.labelStatus !== "missing" ? (
                  <>
                    <Button type="button" variant="outline" className="min-h-11" onClick={() => printOne(item.orderId, "cropped")}>
                      {tLabels("labelOnly")}
                    </Button>
                    <Button type="button" variant="outline" className="min-h-11" onClick={() => printOne(item.orderId, "original")}>
                      {tLabels("fullFile")}
                    </Button>
                  </>
                ) : null}
                <Button type="button" variant="outline" className="min-h-11" onClick={() => printOne(item.orderId, "item-sheet")}>
                  {tLabels("itemSheet")}
                </Button>
                <Button type="button" variant="outline" className="min-h-11" onClick={() => setAdjustId(adjustId === item.orderId ? null : item.orderId)}>
                  {tLabels("attachRecrop")}
                </Button>
                <Button variant="outline" className="min-h-11" asChild>
                  <Link href={`/logistics/packing?order=${item.orderId}`}>{t("openToPack")}</Link>
                </Button>
              </div>
              {adjustId === item.orderId ? (
                <OrderLabelPanel orderId={item.orderId} channel={item.channel} label={labelView} canDispatch timeZone={timeZone} />
              ) : null}
            </li>
          );
        })}
      </ul>
      {lastPage > 1 ? (
        <nav className="flex flex-wrap items-center gap-2" aria-label={t("pages")}>
          {queue.page > 1 ? (
            <Button variant="outline" className="min-h-11" asChild>
              <Link href={packingHref(queue.q, queue.page - 1)}>{t("previous")}</Link>
            </Button>
          ) : null}
          <p className="text-sm tabular-nums">{t("pageOf", { page: queue.page, pages: lastPage })}</p>
          {queue.page < lastPage ? (
            <Button variant="outline" className="min-h-11" asChild>
              <Link href={packingHref(queue.q, queue.page + 1)}>{t("next")}</Link>
            </Button>
          ) : null}
        </nav>
      ) : null}
    </section>
  );
}
