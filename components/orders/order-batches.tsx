"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { reallocateOrderBatchesAction } from "@/app/(dashboard)/orders/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toastSuccess } from "@/components/ui/toaster";
import { formatDate, formatNumber } from "@/lib/format";
import type { OrderBatchAllocationDTO } from "@/lib/inventory/dto";

/** Which batches an order holds or shipped, and the way out when a reserved one expired before dispatch. */
export function OrderBatches({
  orderId,
  updatedAt,
  allocations,
  canManage,
  onShelf,
}: {
  orderId: string;
  updatedAt: string;
  allocations: OrderBatchAllocationDTO[];
  canManage: boolean;
  /** Not dispatched yet. */
  onShelf: boolean;
}) {
  const t = useTranslations("batches");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const key = useRef(newIdempotencyKey());
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const call = useActionCall(setError);
  if (allocations.length === 0) return null;
  const expired = allocations.some((a) => a.mustReallocate);
  // Booked out by an invoice: reallocation only works on units that are still reserved.
  const invoicedExpired = onShelf && !expired && allocations.some((a) => a.expired);

  function reallocate() {
    setError(null);
    startTransition(async () => {
      const result = await call(() => reallocateOrderBatchesAction({ orderId, expectedUpdatedAt: updatedAt, idempotencyKey: key.current }));
      if (!result) return;
      if (!result.ok) {
        setError(message(result));
        return;
      }
      key.current = newIdempotencyKey();
      toastSuccess(t("reallocated"));
      router.refresh();
    });
  }

  return (
    <section aria-labelledby="order-batches" className="mt-4 space-y-2">
      <h3 id="order-batches" className="text-sm font-medium">{t("orderTitle")}</h3>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <ul className="divide-y rounded-md border text-sm">
        {allocations.map((a) => (
          <li key={`${a.productId}:${a.batchId}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <span className="min-w-0">
              <span className="font-mono tabular-nums">{a.sku}</span> · <span className="break-all font-mono tabular-nums">{a.batchNumber}</span>
              <span className="block text-xs tabular-nums text-muted-foreground">{t("expires", { date: formatDate(a.expiryDate, locale, "UTC") })}</span>
            </span>
            <span className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
              {a.mustReallocate || (onShelf && a.expired) ? <StatusBadge tone="danger">{t("expired")}</StatusBadge> : null}
              {Number(a.reservedQty) > 0 ? <span>{t("reserved")} {formatNumber(a.reservedQty, locale)}</span> : null}
              {Number(a.fulfilledQty) > 0 ? <span>{t("shipped")} {formatNumber(a.fulfilledQty, locale)}</span> : null}
              {Number(a.returnedQty) > 0 ? <span>{t("returned")} {formatNumber(a.returnedQty, locale)}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      {invoicedExpired ? <p className="rounded-md border border-amber-600/40 p-3 text-sm text-amber-800 dark:text-amber-300">{t("invoicedExpired")}</p> : null}
      {expired ? (
        <div className="space-y-2 rounded-md border border-amber-600/40 p-3">
          <p className="text-sm text-amber-800 dark:text-amber-300">{t(canManage ? "reallocateHint" : "reallocateAsk")}</p>
          {canManage ? (
            <Button type="button" variant="outline" className="min-h-11 w-full cursor-pointer" disabled={pending} onClick={reallocate}>
              {pending ? t("reallocating") : t("reallocate")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
