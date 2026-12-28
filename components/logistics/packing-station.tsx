"use client";

import { CheckCircle2, ScanBarcode } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { completeOrderPackingAction, findOrderToPackAction } from "@/app/(dashboard)/logistics/packing/actions";
import { AlsoPack } from "@/components/logistics/also-pack";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate, formatNumber } from "@/lib/format";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import {
  applyPackingScan,
  carryPackingProgress,
  packingItemFor,
  packingRemaining,
  packingScans,
  type PackingBatch,
  type PackingItem,
  type PackingProgress,
} from "@/lib/logistics/packing-scan";
import type { OrderPackingDetail, PackingCompleted, PackingLookup } from "@/lib/logistics/pick-pack-dto";
import { packingLookupSchema } from "@/lib/logistics/pick-pack-schemas";
import { playScanErrorTone } from "@/lib/notifications/chime";
import { cn } from "@/lib/utils";

const scannedOf = (progress: PackingProgress, productId: string, batchId: string | null) => progress[`${productId}|${batchId ?? ""}`] ?? "0";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** The id in a link means nothing to a person: it never lands in the field. */
const typed = (code: string) => (UUID.test(code) ? "" : code);

/** A barcode scanner types wherever the focus is. Unless someone is typing in another field, its keys go to `field`. */
function useScannerKeys(field: React.RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const input = field.current;
      if (!input || e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('[role="dialog"]')) return;
      const at = e.target instanceof HTMLElement ? e.target : null;
      const typing = at?.matches('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]');
      // Space presses the focused button or link; a code never starts with one.
      if (typing || e.key === " ") return;
      input.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [field]);
}

/**
 * One order at a time: find it, scan every item (and the batch, where expiry dates are tracked), complete. A refused scan
 * never changes what was scanned before. The server compares everything again when packing is completed.
 */
export function PackingStation({
  initialCode,
  initial,
  heading = "h1",
}: {
  initialCode: string;
  initial: PackingLookup | null;
  heading?: "h1" | "h2";
}) {
  const t = useTranslations("packingScan.ui");
  const tOrders = useTranslations("orders");
  const tChannels = useTranslations("channels");
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [code, setCode] = useState(initialCode);
  const [order, setOrder] = useState<OrderPackingDetail | null>(initial?.order ?? null);
  const [matches, setMatches] = useState<PackingLookup["matches"]>(initial?.matches ?? []);
  const missing = (raw: string) => (UUID.test(raw) ? t("orderGone") : t("notFound", { code: raw }));
  const initialError = initial && !initial.order && initial.matches.length === 0 ? missing(initialCode) : null;
  const [error, setError] = useState<string | null>(initialError);
  const [done, setDone] = useState<PackingCompleted | null>(null);
  const call = useActionCall(setError);
  const field = useRef<HTMLInputElement>(null);

  /** The link this screen was opened with, and whether "next order" has already left it behind. */
  const [link, setLink] = useState({ code: initialCode, left: false });
  if (link.code !== initialCode) {
    setLink({ code: initialCode, left: false });
    // After "next order" the address loses its ?order=. That must not clear what was scanned since.
    if (initialCode || !link.left) {
      setCode(initialCode);
      setOrder(initial?.order ?? null);
      setMatches(initial?.matches ?? []);
      setError(initialError);
      setDone(null);
    }
  }

  // Ready for the scanner whenever the order field is the next step. Selected, so the next scan replaces the old number.
  const asksOrder = order === null || order.blocked !== null;
  useScannerKeys(field);
  useEffect(() => {
    if (pending || !asksOrder) return;
    field.current?.focus();
    field.current?.select();
  }, [pending, asksOrder, error, order]);

  function find(raw: string) {
    const parsed = packingLookupSchema.safeParse(raw);
    setDone(null);
    setMatches([]);
    setOrder(null);
    if (!parsed.success) return setError(t("lookupInvalid"));
    setError(null);
    startTransition(async () => {
      const result = await call(() => findOrderToPackAction(parsed.data));
      if (!result) return;
      if (!result.ok) {
        setError(result.error === "not_found" ? missing(parsed.data) : message(result));
        playScanErrorTone();
        return;
      }
      setCode(parsed.data);
      setOrder(result.data.order);
      setMatches(result.data.matches);
    });
  }

  function reset() {
    setOrder(null);
    setMatches([]);
    setDone(null);
    setError(null);
    setCode("");
    if (field.current) {
      field.current.value = "";
      field.current.focus();
    }
    if (!initialCode) return;
    setLink((prev) => ({ ...prev, left: true }));
    window.history.replaceState(null, "", "/logistics/packing");
  }

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <header className="space-y-1">
        {heading === "h2" ? <h2 className="text-base font-semibold">{t("title")}</h2> : <h1 className="text-base font-semibold">{t("title")}</h1>}
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </header>

      {done ? (
        <Alert variant="success" className="space-y-3">
          <p className="flex items-center gap-2 text-base font-semibold">
            <CheckCircle2 className="size-5 shrink-0" aria-hidden="true" />
            <span className="break-all tabular-nums">{t(done.replayed ? "packedReplayed" : "packed", { number: done.orderNumber ?? code })}</span>
          </p>
          <p className="tabular-nums">{t("packedUnits", { units: Number(done.units) })}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="min-h-11 cursor-pointer" onClick={reset}>
              <ScanBarcode aria-hidden="true" />
              {t("nextOrder")}
            </Button>
            <Button variant="outline" className="min-h-11 cursor-pointer text-foreground" asChild>
              <Link href={`/logistics?view=dispatch&orderId=${done.orderId}`} prefetch={false}>{t("ship")}</Link>
            </Button>
          </div>
        </Alert>
      ) : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}

      {asksOrder ? (
        <form
          className="rounded-md border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            find(field.current?.value ?? "");
          }}
        >
          <fieldset disabled={pending} className="min-w-0 space-y-1.5">
            <Label htmlFor="pack-order">{t("orderLabel")}</Label>
            <div className="flex gap-2">
              <Input ref={field} id="pack-order" autoFocus autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={120} enterKeyHint="search" defaultValue={done ? "" : typed(code)} aria-describedby="pack-order-hint" className="min-h-12 min-w-0 flex-1 font-mono tabular-nums" />
              <Button type="submit" className="min-h-12 cursor-pointer">{pending ? t("finding") : t("find")}</Button>
            </div>
            <p id="pack-order-hint" className="text-xs text-muted-foreground">{t("orderHint")}</p>
          </fieldset>
        </form>
      ) : null}

      {matches.length > 0 ? (
        <section aria-labelledby="pack-matches" className="space-y-2">
          <h2 id="pack-matches" className="break-all text-sm font-medium">{t("matchesTitle", { code })}</h2>
          <p className="text-xs text-muted-foreground">{t("matchesHint")}</p>
          <ul className="divide-y rounded-md border text-sm">
            {matches.map((m) => (
              <li key={m.orderId}>
                <button type="button" disabled={pending} aria-label={t("choose", { number: m.orderNumber, store: m.storeName ?? tChannels(channelKey(m.channel)) })} className="flex min-h-14 w-full cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring" onClick={() => find(m.orderId)}>
                  <span className="min-w-0">
                    <span className="break-all font-mono tabular-nums">{m.orderNumber}</span>
                    <span className="block text-xs text-muted-foreground">{m.storeName ?? tChannels(channelKey(m.channel))}</span>
                  </span>
                  <StatusBadge tone={orderStatusTone(m.status)}>{tOrders(`status.${orderStatusKey(m.status)}`)}</StatusBadge>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {order ? (
        <PackOrder
          key={`${order.orderId}:${order.updatedAt}`}
          initial={order}
          onAnother={reset}
          onPacked={(result) => {
            setError(null);
            setOrder(null);
            setCode("");
            setDone(result);
          }}
        />
      ) : null}
    </div>
  );
}

type Feedback = { kind: "error" | "ok" | "info"; text: string; at: number };

function PackOrder({ initial, onAnother, onPacked }: { initial: OrderPackingDetail; onAnother: () => void; onPacked: (result: PackingCompleted) => void }) {
  const t = useTranslations("packingScan.ui");
  const tScan = useTranslations("packingScan");
  const tOrders = useTranslations("orders");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [order, setOrder] = useState(initial);
  const [progress, setProgress] = useState<PackingProgress>({});
  const [waiting, setWaiting] = useState<{ item: PackingItem; quantity: string } | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [canReload, setCanReload] = useState(false);
  const [checked, setChecked] = useState(false);
  const [ask, setAsk] = useState<"startOver" | "another" | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const units = useRef<HTMLInputElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const key = useRef(newIdempotencyKey());

  const say = (kind: Feedback["kind"], text: string) => {
    setFeedback((prev) => ({ kind, text, at: (prev?.at ?? 0) + 1 }));
    // The packer looks at the parcel, not at the screen.
    if (kind === "error") playScanErrorTone();
  };
  const call = useActionCall((text) => say("error", text));
  const items = order.requiredItems;
  const { complete } = packingRemaining(items, progress);
  const manualOpen = order.manualItems.length > 0 && !checked;
  const number = (v: string) => formatNumber(v, locale);

  const started = waiting !== null || Object.keys(progress).length > 0;
  const tCommon = useTranslations("common");
  const tooMany = (quantity: string) => !(Number(quantity) > 0) || items.every((i) => Number(quantity) > Number(i.requiredQty));

  useScannerKeys(field);
  useEffect(() => {
    if (!pending) field.current?.focus();
  }, [pending, waiting]);

  const leaveText = t("leaveConfirm");
  useEffect(() => {
    if (!started) return;
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    // Links inside the app don't unload the page, so they ask here.
    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      if (!link || link.getAttribute("target") === "_blank" || e.ctrlKey || e.metaKey || e.shiftKey || window.confirm(leaveText)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [started, leaveText]);

  /** Every scan lands here. A refusal only sets the message: progress stays as it was. */
  function apply(item: { code: string; quantity: string }, batch: { number: string; expiryDate?: string } | null) {
    // Another item came instead of the batch: say that the first one is not in the count.
    const dropped = batch === null && waiting !== null && packingItemFor(items, item.code)?.productId !== waiting.item.productId ? `${t("notCounted", { sku: waiting.item.sku })} ` : "";
    const result = applyPackingScan(items, progress, { code: item.code, quantity: item.quantity, batchNumber: batch?.number ?? null, expiryDate: batch?.expiryDate ?? null });
    const shown = batch?.number ?? item.code;
    if (!result.ok) {
      const found = items.find((i) => i.productId === result.productId);
      if (result.code === "batch_required" && found) {
        // Not a mistake: the next scan is the batch.
        setWaiting({ item: found, quantity: item.quantity });
        say("info", dropped + t("nowBatch", { sku: found.sku }));
        return;
      }
      if (result.code !== "wrong_batch") setWaiting(null);
      if (result.code === "invalid_quantity" && units.current) units.current.value = "1";
      say("error", dropped + t("refusedCode", { message: tScan(`refusal.${result.code}`), code: shown }));
      return;
    }
    const sku = items.find((i) => i.productId === result.productId)?.sku ?? item.code;
    setProgress(result.progress);
    setWaiting(null);
    if (units.current) units.current.value = "1";
    say(dropped ? "info" : "ok", dropped + t("scanned", { sku: batch ? `${sku} · ${batch.number}` : sku, scanned: number(result.scannedQty), required: number(result.requiredQty) }));
  }

  function onScan(e: React.FormEvent) {
    e.preventDefault();
    const input = field.current;
    const code = input?.value.trim() ?? "";
    if (!input || !code) return;
    input.value = "";
    input.focus();
    if (waiting) {
      const isBatch = waiting.item.reservedBatches.some((b) => b.batchNumber.toLowerCase() === code.toLowerCase());
      // The packer picked up something else instead of scanning the batch.
      if (isBatch || !packingItemFor(items, code)) return apply({ code: waiting.item.sku, quantity: waiting.quantity }, { number: code });
    }
    // While the batch is asked for, the units field is away: the same item again keeps the units it was scanned with.
    const same = waiting !== null && packingItemFor(items, code)?.productId === waiting.item.productId;
    apply({ code, quantity: same ? waiting.quantity : units.current?.value.trim() || "1" }, null);
  }

  function reload() {
    startTransition(async () => {
      const result = await call(() => findOrderToPackAction(order.orderId));
      if (!result) return;
      if (!result.ok) return say("error", message(result));
      if (!result.data.order) return say("error", t("orderGone"));
      setOrder(result.data.order);
      setProgress(carryPackingProgress(result.data.order.requiredItems, progress));
      setWaiting(null);
      setChecked(false);
      setCanReload(false);
      say("ok", t("reloaded"));
    });
  }

  function submit() {
    startTransition(async () => {
      const result = await call(() =>
        completeOrderPackingAction({ orderId: order.orderId, expectedUpdatedAt: order.updatedAt, scans: packingScans(progress), manualItemsChecked: checked, idempotencyKey: key.current })
      );
      if (!result) return;
      if (result.ok) return onPacked(result.data);
      say("error", message(result));
      setCanReload(true);
      top.current?.scrollIntoView({ block: "nearest" });
    });
  }

  function confirmed() {
    if (ask === "another") return onAnother();
    setProgress({});
    setWaiting(null);
    setFeedback(null);
    setChecked(false);
    setAsk(null);
    key.current = newIdempotencyKey();
  }

  const packed = order.blocked === "already_verified";
  return (
    <div className="space-y-4">
      <div ref={top} className="flex flex-wrap items-start justify-between gap-3 rounded-md border p-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="break-all font-mono text-base font-semibold tabular-nums">{order.orderNumber}</h2>
            <StatusBadge tone={orderStatusTone(order.status)}>{tOrders(`status.${orderStatusKey(order.status)}`)}</StatusBadge>
          </div>
          <p className="text-sm text-muted-foreground">
            {tChannels(channelKey(order.channel))}
            {order.shippingName ? ` · ${t("shipTo", { name: order.shippingName })}` : ""}
          </p>
        </div>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => (started ? setAsk("another") : onAnother())}>{t("anotherOrder")}</Button>
      </div>

      {/* Above the scan field: below it, a phone hides it behind the button at the bottom. */}
      <div className="space-y-2">
        {feedback?.kind === "error" ? <Alert key={feedback.at} variant="destructive" className="break-words border-red-700 bg-red-700 text-lg font-semibold tabular-nums text-white dark:border-red-700">{feedback.text}</Alert> : null}
        {/* Always there: screen readers only announce changes inside a region they already know. */}
        <div aria-live="polite" aria-atomic="true">
          {feedback && feedback.kind !== "error" ? <Alert key={feedback.at} role={undefined} variant={feedback.kind === "ok" ? "success" : "default"} className={cn("break-words text-base font-medium tabular-nums", feedback.kind === "info" && "border-amber-600/40 text-amber-800 dark:text-amber-300")}>{feedback.text}</Alert> : null}
        </div>
        {canReload ? <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={reload}>{t("reload")}</Button> : null}
      </div>

      {order.blocked ? (
        <Alert variant={packed ? "success" : "destructive"} className="space-y-2">
          <p>{tScan(`blocked.${order.blocked}`)}</p>
          <Button variant="outline" className="min-h-11 cursor-pointer text-foreground" asChild>
            {packed && order.status === "packed" ? (
              <Link href={`/logistics?view=dispatch&orderId=${order.orderId}`} prefetch={false}>{t("ship")}</Link>
            ) : (
              <Link href={`/orders?orderId=${order.orderId}`} prefetch={false}>{t("openOrder")}</Link>
            )}
          </Button>
        </Alert>
      ) : items.length > 0 ? (
        <form onSubmit={onScan} className="space-y-2 rounded-md border p-3">
          <fieldset disabled={pending} className="min-w-0 space-y-2">
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor="pack-scan" className="break-all">{waiting ? t("scanBatch", { sku: waiting.item.sku }) : t("scanItem")}</Label>
                <Input ref={field} id="pack-scan" autoFocus autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={120} enterKeyHint="next" aria-describedby="pack-scan-hint" className="min-h-12 font-mono tabular-nums" />
              </div>
              <Button type="submit" variant="outline" className="min-h-12 cursor-pointer">{t("add")}</Button>
            </div>
            <p id="pack-scan-hint" className="text-xs text-muted-foreground">{t(waiting ? "scanBatchHint" : "scanItemHint")}</p>
            {waiting ? (
              <div className="flex flex-wrap gap-2">
                {waiting.item.reservedBatches.map((b) => (
                  <Button key={b.batchId} type="button" variant="outline" className="h-auto min-h-11 cursor-pointer whitespace-normal break-all tabular-nums" onClick={() => apply({ code: waiting.item.sku, quantity: waiting.quantity }, { number: b.batchNumber, expiryDate: b.expiryDate })}>
                    {t("chooseBatch", { number: b.batchNumber, date: formatDate(b.expiryDate, locale, "UTC") })}
                  </Button>
                ))}
                <Button type="button" variant="ghost" className="min-h-11 cursor-pointer" onClick={() => { setWaiting(null); setFeedback(null); }}>{t("cancelBatch")}</Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Label htmlFor="pack-units" className="text-xs text-muted-foreground">{t("units")}</Label>
                <Input ref={units} id="pack-units" inputMode="decimal" autoComplete="off" defaultValue="1" maxLength={15} className="min-h-11 w-20 text-right tabular-nums" onFocus={(e) => e.currentTarget.select()} onKeyDown={(e) => {
                  // Back to the scanner field, never a half-typed submit.
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  // A scan that landed here: the number typed so far and the barcode run together.
                  if (tooMany(e.currentTarget.value.trim())) {
                    e.currentTarget.value = "1";
                    say("error", t("unitsInvalid"));
                  }
                  field.current?.focus();
                }} />
              </div>
            )}
          </fieldset>
        </form>
      ) : null}

      {packed ? null : <AlsoPack items={order.associatedItems} />}

      {packed ? null : <section aria-labelledby="pack-items" className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 id="pack-items" className="text-sm font-medium">{t("items")}</h3>
          {started ? (
            <Button type="button" variant="ghost" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => setAsk("startOver")}>{t("startOver")}</Button>
          ) : null}
        </div>
        {items.length === 0 ? <p className="rounded-md border p-3 text-sm text-muted-foreground">{t("noItems")}</p> : (
          <ul className="divide-y rounded-md border">
            {items.map((item) => <PackItem key={item.productId} item={item} progress={progress} active={waiting?.item.productId === item.productId} />)}
          </ul>
        )}
      </section>}

      {order.manualItems.length > 0 && !packed ? (
        <section aria-labelledby="pack-manual" className="space-y-2 rounded-md border p-3">
          <h3 id="pack-manual" className="text-sm font-medium">{t("manualTitle")}</h3>
          <p className="text-xs text-muted-foreground">{t("manualHint")}</p>
          <ul className="space-y-1 text-sm">
            {order.manualItems.map((m, i) => (
              <li key={i} className="flex justify-between gap-3">
                <span className="min-w-0">{m.name}{m.sku ? <> · <span className="font-mono tabular-nums">{m.sku}</span></> : null}</span>
                <span className="font-semibold tabular-nums">{number(m.quantity)}</span>
              </li>
            ))}
          </ul>
          {!order.blocked ? (
            <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-medium">
              <input type="checkbox" className="size-5 shrink-0" checked={checked} disabled={pending} onChange={(e) => { setChecked(e.target.checked); field.current?.focus(); }} />
              {t("manualConfirm")}
            </label>
          ) : null}
        </section>
      ) : null}

      {!order.blocked ? (
        <div data-form-actions className={cn("space-y-1 border-t bg-background py-3", complete && "sticky bottom-0 z-[45]")}>
          <Button type="button" className="min-h-12 w-full cursor-pointer" disabled={pending || !complete || manualOpen} onClick={submit}>{pending ? t("completing") : t("complete")}</Button>
          {!complete ? <p className="text-center text-xs text-muted-foreground">{t("completeHint")}</p> : manualOpen ? <p className="text-center text-xs text-muted-foreground">{t("manualFirst")}</p> : null}
        </div>
      ) : null}

      {/* Not window.confirm: the Enter of the next scan would accept it. Here it presses Back. */}
      <Dialog open={ask !== null} onOpenChange={(open) => !open && setAsk(null)}>
        <DialogContent data-density="touch" className="space-y-4 p-5" onCloseAutoFocus={(e) => { e.preventDefault(); field.current?.focus(); }}>
          <DialogTitle className="text-base font-semibold">{t("startOverConfirm")}</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">{t("startOverHint")}</DialogDescription>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" autoFocus className="min-h-11 cursor-pointer" onClick={() => setAsk(null)}>{tCommon("back")}</Button>
            <Button type="button" variant="destructive" className="min-h-11 cursor-pointer" onClick={confirmed}>{t("startOverYes")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function PackItem({ item, progress, active }: { item: PackingItem; progress: PackingProgress; active: boolean }) {
  const t = useTranslations("packingScan.ui");
  const locale = useLocale();
  const { complete } = packingRemaining([item], progress);
  return (
    <li className={cn("space-y-2 p-3 text-sm", complete && "bg-emerald-50 dark:bg-emerald-950/40", active && "bg-muted")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-all font-mono font-medium tabular-nums">{item.sku}</p>
          <p className="text-xs text-muted-foreground">{item.name}</p>
          <p className="break-all text-xs tabular-nums text-muted-foreground">{item.barcode ? t("barcode", { code: item.barcode }) : t("noBarcode")}</p>
        </div>
        {item.trackExpiry ? (complete ? <StatusBadge tone="success">{t("done")}</StatusBadge> : null) : <Count scanned={scannedOf(progress, item.productId, null)} required={item.requiredQty} uom={item.uom} />}
      </div>
      {item.trackExpiry ? (
        <ul className="space-y-1">
          {item.reservedBatches.map((b: PackingBatch) => (
            <li key={b.batchId} className="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2">
              <span className="min-w-0 tabular-nums">
                <span className="break-all">{t("batch", { number: b.batchNumber })}</span>
                <span className="block text-xs text-muted-foreground">{t("expires", { date: formatDate(b.expiryDate, locale, "UTC") })}</span>
                {b.expired ? <StatusBadge tone="danger">{t("expired")}</StatusBadge> : null}
              </span>
              <Count scanned={scannedOf(progress, item.productId, b.batchId)} required={b.requiredQty} uom={item.uom} />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function Count({ scanned, required, uom }: { scanned: string; required: string; uom: string }) {
  const t = useTranslations("packingScan.ui");
  const locale = useLocale();
  const all = scanned === required;
  return (
    <span className="shrink-0 text-right tabular-nums">
      <span className="sr-only">{t("progress", { scanned: formatNumber(scanned, locale), required: formatNumber(required, locale) })}</span>
      <span aria-hidden="true" className={cn("block text-lg font-semibold leading-tight", all && "text-emerald-700 dark:text-emerald-400")}>
        {formatNumber(scanned, locale)} / {formatNumber(required, locale)}
      </span>
      <span className="text-xs text-muted-foreground">{all ? t("done") : uom}</span>
    </span>
  );
}
