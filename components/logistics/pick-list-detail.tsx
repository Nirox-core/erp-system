"use client";

import { FileDown } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { closePickListAction } from "@/app/(dashboard)/logistics/pick-lists/actions";
import { AlsoPack } from "@/components/logistics/also-pack";
import { PickListStatusBadge } from "@/components/logistics/pick-list-status-badge";
import { packingHref } from "@/components/logistics/scan-pack-link";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, formatDateTime, formatNumber } from "@/lib/format";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import type { CombinedPickList } from "@/lib/logistics/pick-pack-dto";
import { cn } from "@/lib/utils";

export function PickListDetail({ list, canReallocate, timeZone }: { list: CombinedPickList; canReallocate: boolean; timeZone: string }) {
  const t = useTranslations("pickLists");
  const tOrders = useTranslations("orders");
  const tChannels = useTranslations("channels");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const call = useActionCall(setError);
  const expiredOrders = [...new Map(list.lines.filter((l) => l.reservedBatchExpired).flatMap((l) => l.orders.map((o) => [o.orderId, o.orderNumber] as const)))];

  function close(status: "completed" | "cancelled") {
    setAsking(false);
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await call(() => closePickListAction({ pickListId: list.id, status }));
      if (!result) return;
      if (result.ok) setNotice(t(status === "completed" ? "completedNotice" : "cancelledNotice"));
      else setError(message(result));
      // Also after a refusal: someone else closed it, so show what it is now.
      router.refresh();
    });
  }

  const createdAt = formatDateTime(list.createdAt, locale, timeZone);
  const closedAt = formatDateTime(list.closedAt, locale, timeZone);
  return (
    <div className="space-y-4">
      <header className="space-y-2">
        <Link href="/logistics/pick-lists" className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline-offset-2 hover:underline">{t("back")}</Link>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="font-mono text-base font-semibold tabular-nums">{list.number}</h1>
              <PickListStatusBadge status={list.status} />
            </div>
            <p className="text-sm text-muted-foreground"><span className="font-mono tabular-nums">{list.warehouseCode}</span> · {list.warehouseName}</p>
            <p className="text-xs tabular-nums text-muted-foreground">
              {list.createdBy ? t("createdBy", { at: createdAt, name: list.createdBy }) : t("createdAt", { at: createdAt })}
              {list.status === "completed" ? ` · ${t("completedAt", { at: closedAt })}` : null}
              {list.status === "cancelled" ? ` · ${t("cancelledAt", { at: closedAt })}` : null}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="min-h-11 cursor-pointer" asChild>
              <a href={`/logistics/pick-lists/${list.id}/pdf`} target="_blank" rel="noopener">
                <FileDown aria-hidden="true" />
                {t("pdf")}
              </a>
            </Button>
            {list.status === "open" ? (
              <>
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => setAsking(true)}>{t("cancel")}</Button>
                <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => close("completed")}>{pending ? tCommon("saving") : t("complete")}</Button>
              </>
            ) : null}
          </div>
        </div>
      </header>

      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {list.status === "open" && list.hasExpiredBatches ? (
        <Alert variant="destructive" className="space-y-2">
          <p className="font-medium">{t("expiredTitle")}</p>
          <p>{t(canReallocate ? "expiredManager" : "expiredStaff")}</p>
          <ul className="flex flex-wrap gap-2">
            {expiredOrders.map(([id, number]) => (
              <li key={id}>
                <Button variant="outline" className="min-h-11 cursor-pointer font-mono tabular-nums text-foreground" asChild>
                  <Link href={`/orders?orderId=${id}`} prefetch={false}>{t("reallocate", { number })}</Link>
                </Button>
              </li>
            ))}
          </ul>
        </Alert>
      ) : null}

      <AlsoPack items={list.associatedItems} />

      <section aria-labelledby="pl-items" className="space-y-2">
        <h2 id="pl-items" className="text-sm font-medium">{t("itemsTitle")}</h2>
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("bin")}</TableHead>
                <TableHead>{t("product")}</TableHead>
                <TableHead className="text-right">{t("quantity")}</TableHead>
                <TableHead className="hidden md:table-cell">{t("batch")}</TableHead>
                <TableHead>{t("forOrders")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.lines.length === 0 ? (
                <TableRow><TableCell colSpan={5} className="h-24 text-center text-muted-foreground">{t("noItems")}</TableCell></TableRow>
              ) : (
                list.lines.map((l) => (
                  <TableRow key={`${l.productId}:${l.batchId ?? ""}`} className={cn("align-top", l.reservedBatchExpired && "bg-red-50 dark:bg-red-950/40")}>
                    <TableCell className="whitespace-nowrap font-mono tabular-nums">{l.binCode ?? <span className="font-sans text-muted-foreground">{t("noBin")}</span>}</TableCell>
                    <TableCell className="min-w-40">
                      <span className="font-mono tabular-nums">{l.sku}</span>
                      <span className="block text-xs text-muted-foreground">{l.name}</span>
                      {l.barcode ? <span className="block font-mono text-xs tabular-nums text-muted-foreground">{t("barcode", { code: l.barcode })}</span> : null}
                      {/* On a phone the batch sits here, so bin, batch and quantity fit without scrolling sideways. */}
                      {l.batchNumber ? <span className="mt-1 block tabular-nums md:hidden"><BatchOf line={l} /></span> : null}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right tabular-nums"><span className="text-base font-semibold">{formatNumber(l.totalQty, locale)}</span> <span className="text-xs text-muted-foreground">{l.uom}</span></TableCell>
                    <TableCell className="hidden whitespace-nowrap tabular-nums md:table-cell"><BatchOf line={l} /></TableCell>
                    <TableCell>
                      <ul className="space-y-0.5 text-xs tabular-nums">
                        {l.orders.map((o) => <li key={o.orderId} className="whitespace-nowrap"><span className="font-mono">{o.orderNumber}</span> × {formatNumber(o.quantity, locale)}</li>)}
                      </ul>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      {list.manualItems.length > 0 ? (
        <section aria-labelledby="pl-manual" className="space-y-2">
          <h2 id="pl-manual" className="text-sm font-medium">{t("manualTitle")}</h2>
          <p className="text-xs text-muted-foreground">{t("manualHint")}</p>
          <ul className="divide-y rounded-md border text-sm">
            {list.manualItems.map((m, i) => (
              <li key={`${m.orderId}:${i}`} className="flex justify-between gap-3 px-3 py-2">
                <span className="min-w-0">{m.name}{m.sku ? <> · <span className="font-mono tabular-nums">{m.sku}</span></> : null}<span className="block font-mono text-xs tabular-nums text-muted-foreground">{m.orderNumber}</span></span>
                <span className="font-semibold tabular-nums">{formatNumber(m.quantity, locale)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="pl-orders" className="space-y-2">
        <h2 id="pl-orders" className="text-sm font-medium">{t("ordersTitle")}</h2>
        <ul className="divide-y rounded-md border text-sm">
          {list.orders.map((o) => (
            <li key={o.orderId} className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-3 py-2">
              <span className="min-w-0">
                <span className="break-all font-mono tabular-nums">{o.orderNumber}</span>
                <span className="block text-xs text-muted-foreground">{tChannels(channelKey(o.channel))}</span>
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={orderStatusTone(o.status)}>{tOrders(`status.${orderStatusKey(o.status)}`)}</StatusBadge>
                {o.excluded ? <span className="text-xs text-muted-foreground">{t("excluded")}</span> : null}
                {o.status === "pending" ? <span className="text-xs text-muted-foreground">{t("confirmFirst")}</span> : null}
                {o.status === "confirmed" ? (
                  <Button variant="outline" className="min-h-11 cursor-pointer" asChild>
                    <Link href={packingHref(o.orderId)} prefetch={false} aria-label={t("openPackingFor", { number: o.orderNumber })}>{t("openPacking")}</Link>
                  </Button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogContent className="space-y-4 p-5">
          <DialogTitle className="text-base font-semibold">{t("cancelTitle")}</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">{t("cancelBody")}</DialogDescription>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setAsking(false)}>{tCommon("back")}</Button>
            <Button type="button" variant="destructive" className="min-h-11 cursor-pointer" onClick={() => close("cancelled")}>{t("cancelConfirm")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function BatchOf({ line }: { line: CombinedPickList["lines"][number] }) {
  const t = useTranslations("pickLists");
  const locale = useLocale();
  if (!line.batchNumber || !line.expiryDate) return "—";
  return (
    <>
      <span className="font-mono">{line.batchNumber}</span>
      <span className="block text-xs text-muted-foreground">{t("expires", { date: formatDate(line.expiryDate, locale, "UTC") })}</span>
      {line.reservedBatchExpired ? <StatusBadge tone="danger">{t("expiredFlag")}</StatusBadge> : null}
    </>
  );
}
