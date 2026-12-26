"use client";

import { Download, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { commitOrderImportAction, previewOrderImportAction } from "@/app/(dashboard)/orders/import-actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { isOrderImportPreset, ORDER_IMPORT_MAX_BYTES, ORDER_IMPORT_PRESETS, type OrderImportIssue, type OrderImportPreset } from "@/lib/orders/csv-import";
import type { OrderImportResult } from "@/lib/orders/import-dto";
import { cn } from "@/lib/utils";

type Location = { id: string; code: string; name: string };
type Setup = { preset: OrderImportPreset; warehouseId: string; storeId: string; confirm: boolean; file: File | null };

const PRESET_LABEL = { generic: "presetGeneric", flipkart: "presetFlipkart", amazon: "presetAmazon" } as const;
/** The rest is counted: a broken file repeats the same problem on every row. */
const ISSUES_SHOWN = 100;
const ORDERS_SHOWN = 100;

/** File and options -> dry run -> all orders or none. Mounted while open, so it always starts empty. */
export function OrderImportDrawer({ warehouses, stores, onClose }: { warehouses: Location[]; stores: { id: string; name: string }[]; onClose: () => void }) {
  const t = useTranslations("orderImport.ui");
  const tFile = useTranslations("orderImport.file");
  const tOrders = useTranslations("orders");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  // Only for our own stores: a marketplace file must not land under one of them unnoticed.
  const onlyStore = stores.length === 1 ? stores[0]!.id : "";
  const [setup, setSetup] = useState<Setup>({ preset: "generic", warehouseId: warehouses[0]?.id ?? "", storeId: onlyStore, confirm: true, file: null });
  const [result, setResult] = useState<OrderImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const call = useActionCall(setError);
  // One key per file and options. A repeat after a lost reply returns the orders that were saved.
  const key = useRef(newIdempotencyKey());
  const body = useRef<HTMLDivElement>(null);
  // The buttons are in the footer; the answer is at the top.
  useEffect(() => {
    // Braces: scrollTo returns a promise in newer browsers, and an effect may only return a clean-up function.
    body.current?.scrollTo({ top: 0 });
  }, [step, result, error]);
  const storeMissing = setup.preset === "generic" && !setup.storeId;

  function change(patch: Partial<Setup>) {
    setSetup((prev) => ({ ...prev, ...patch }));
    setError(null);
    setResult(null);
    key.current = newIdempotencyKey();
  }

  function pickFile(file: File | undefined) {
    if (file && file.size > ORDER_IMPORT_MAX_BYTES) {
      change({ file: null });
      return setError(tFile("too_large"));
    }
    change({ file: file ?? null });
  }

  function fileMessage(failure: ActionFailure): string {
    const code = failure.fieldErrors?.file?.[0];
    if (code && tFile.has(code as "empty")) return tFile(code as "unknown_column", { column: failure.detail ?? "" });
    if (failure.fieldErrors?.manualStoreId) return t("storeRequired");
    return message(failure);
  }

  function send(commit: boolean) {
    const file = setup.file;
    if (!file) return;
    const fd = new FormData();
    fd.set("preset", setup.preset);
    fd.set("warehouseId", setup.warehouseId);
    fd.set("manualStoreId", setup.storeId);
    fd.set("confirmOnImport", String(setup.confirm));
    if (commit) fd.set("idempotencyKey", key.current);
    setError(null);
    startTransition(async () => {
      try {
        // The browser refuses to read a file that was saved again after it was chosen.
        fd.set("file", new File([await file.arrayBuffer()], file.name, { type: file.type }));
      } catch {
        setSetup((prev) => ({ ...prev, file: null }));
        setStep(1);
        return setError(t("fileChanged"));
      }
      const res = await call(() => (commit ? commitOrderImportAction(fd) : previewOrderImportAction(fd)));
      if (!res) return;
      if (!res.ok) return setError(fileMessage(res));
      setResult(res.data);
      const saved = res.data.status === "committed" || res.data.status === "replayed";
      setStep(saved ? 3 : 2);
      if (saved) router.refresh();
    });
  }

  function another() {
    change({ file: null });
    setStep(1);
  }

  const summary = result?.summary;
  const canCommit = result?.status === "preview" && result.errors.length === 0 && result.summary.readyOrders > 0 && result.summary.readyOrders === result.summary.orders;

  return (
    <Sheet open onOpenChange={(next) => !next && !pending && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("subtitle")}</SheetDescription>
        </SheetHeader>
        <div ref={body} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
          <ol className="flex gap-4 text-xs tabular-nums text-muted-foreground" aria-label={t("stepsLabel")}>
            {([1, 2, 3] as const).map((n) => (
              <li key={n} aria-current={step === n ? "step" : undefined} className={cn(step === n && "font-semibold text-foreground")}>{t(`step${n}`)}</li>
            ))}
          </ol>
          {error ? <Alert variant="destructive">{error}</Alert> : null}

          {step === 1 ? (
            <form onSubmit={(e) => { e.preventDefault(); send(false); }}>
              <fieldset disabled={pending} className="min-w-0 space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="oi-preset">{t("preset")}</Label>
                  <NativeSelect id="oi-preset" className="min-h-11" value={setup.preset} onChange={(e) => { if (isOrderImportPreset(e.target.value)) change({ preset: e.target.value, storeId: e.target.value === "generic" ? onlyStore : "" }); }}>
                    {ORDER_IMPORT_PRESETS.map((p) => <option key={p} value={p}>{t(PRESET_LABEL[p])}</option>)}
                  </NativeSelect>
                  {setup.preset !== "generic" ? <p className="text-xs text-muted-foreground">{t("marketplaceHint")}</p> : null}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
                  <p className="min-w-0 flex-1 basis-56 text-sm text-muted-foreground">{t("sampleHint")}</p>
                  <Button variant="outline" className="min-h-11 cursor-pointer" asChild>
                    <a href={`/orders/import/sample?preset=${setup.preset}`} download>
                      <Download aria-hidden="true" />
                      {t("downloadSample")}
                    </a>
                  </Button>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="oi-location">{t("location")}</Label>
                    <NativeSelect id="oi-location" className="min-h-11" value={setup.warehouseId} onChange={(e) => change({ warehouseId: e.target.value })}>
                      {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
                    </NativeSelect>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="oi-store">{t(setup.preset === "generic" ? "store" : "storeOptional")}</Label>
                    <NativeSelect id="oi-store" className="min-h-11" value={setup.storeId} disabled={stores.length === 0} onChange={(e) => change({ storeId: e.target.value })}>
                      <option value="">{t(setup.preset === "generic" ? "chooseStore" : "noStore")}</option>
                      {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </NativeSelect>
                  </div>
                </div>
                {storeMissing ? (
                  stores.length === 0 ? (
                    <Alert className="flex flex-wrap items-center justify-between gap-2">
                      <span>{t("noStores")}</span>
                      <Button variant="outline" className="min-h-11 cursor-pointer" asChild><Link href="/integrations/stores">{t("addStore")}</Link></Button>
                    </Alert>
                  ) : <p className="text-xs text-muted-foreground">{t("storeRequired")}</p>
                ) : null}
                <div>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-medium">
                    <input type="checkbox" className="size-5 shrink-0" checked={setup.confirm} aria-describedby="oi-confirm-hint" onChange={(e) => change({ confirm: e.target.checked })} />
                    {t("confirm")}
                  </label>
                  <p id="oi-confirm-hint" className="text-xs text-muted-foreground">{t("confirmHint")}</p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="oi-file">{t("file")}</Label>
                  <Input id="oi-file" type="file" accept={setup.preset === "amazon" ? ".csv,.txt,.tsv" : ".csv,text/csv"} aria-describedby="oi-file-hint" className="h-auto min-h-11 py-2" onChange={(e) => pickFile(e.target.files?.[0])} />
                  <p id="oi-file-hint" className="text-xs text-muted-foreground">{t(setup.preset === "amazon" ? "fileHintAmazon" : "fileHint")}</p>
                </div>
                <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={!setup.file || storeMissing || !setup.warehouseId}>
                  {pending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                  {pending ? t("checking") : t("check")}
                </Button>
              </fieldset>
            </form>
          ) : null}

          {step === 2 && result && summary ? (
            <div className="space-y-4">
              <Pills summary={summary} />
              {result.errors.length > 0 ? (
                <Alert variant="destructive" className="tabular-nums">{t("blocked", { count: result.errors.length })}</Alert>
              ) : canCommit ? (
                <Alert variant="success" className="tabular-nums">
                  {t("ready", { count: summary.readyOrders })}
                  {summary.grandTotal && summary.currency ? <span className="block">{t("total", { total: formatMoney(summary.grandTotal, summary.currency, locale) })}</span> : null}
                </Alert>
              ) : (
                <Alert>{t("nothing")}</Alert>
              )}
              <Issues title={t("errorsTitle")} issues={result.errors} result={result} tone="danger" />
              <Issues title={t("warningsTitle")} issues={result.warnings} result={result} tone="warning" />
              <Skipped result={result} />
              <OrdersTable result={result} />
            </div>
          ) : null}

          {step === 3 && result ? (
            <div className="space-y-4">
              <Alert variant="success" className="tabular-nums">{t(result.status === "replayed" ? "replayed" : "committed", { count: result.created.length })}</Alert>
              {result.oversoldStores.length > 0 ? (
                <Alert className="space-y-1 border-amber-600/40 text-amber-800 dark:text-amber-300">
                  <p className="font-medium">{tOrders("oversoldTitle")}</p>
                  <ul className="space-y-0.5 text-sm tabular-nums">
                    {result.oversoldStores.map((s) => (
                      <li key={`${s.store}:${s.sku}`}>{tOrders("oversoldLine", { store: s.store, sku: s.sku, shown: formatNumber(s.websiteQty, locale), left: formatNumber(s.available, locale) })}</li>
                    ))}
                  </ul>
                </Alert>
              ) : null}
              <section aria-labelledby="oi-created" className="space-y-2">
                <h3 id="oi-created" className="text-sm font-medium">{t("createdTitle")}</h3>
                <ul className="divide-y rounded-md border text-sm">
                  {result.created.map((o) => (
                    <li key={o.orderId}>
                      <Link href={`/orders?orderId=${o.orderId}`} prefetch={false} onClick={onClose} className="flex min-h-11 items-center justify-between gap-3 px-3 py-2 hover:bg-muted">
                        <span className="font-mono tabular-nums underline underline-offset-2">{o.orderNumber}</span>
                        <span className="break-all font-mono text-xs tabular-nums text-muted-foreground">{o.ref}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t px-6 py-3">
          <Button type="button" variant="outline" className="mr-auto min-h-11 cursor-pointer" disabled={pending} onClick={onClose}>{tCommon("close")}</Button>
          {step === 2 ? (
            <>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={another}>{t("changeFile")}</Button>
              <Button type="button" className="min-h-11 cursor-pointer tabular-nums" disabled={pending || !canCommit} onClick={() => send(true)}>
                {pending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {pending ? t("committing") : t("commit", { count: summary?.readyOrders ?? 0 })}
              </Button>
            </>
          ) : null}
          {step === 3 ? <Button type="button" className="min-h-11 cursor-pointer" onClick={another}>{t("importAnother")}</Button> : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Pills({ summary }: { summary: OrderImportResult["summary"] }) {
  const t = useTranslations("orderImport.ui");
  const locale = useLocale();
  const pills = [
    ["pillRows", summary.totalRows, "neutral"],
    ["pillOrders", summary.orders, "neutral"],
    ["pillReady", summary.readyOrders, summary.readyOrders > 0 ? "success" : "neutral"],
    ["pillErrors", summary.errors, summary.errors > 0 ? "danger" : "neutral"],
    ["pillWarnings", summary.warnings, summary.warnings > 0 ? "warning" : "neutral"],
    ["pillSkipped", summary.skippedRows, "neutral"],
  ] as const;
  return (
    <ul className="flex flex-wrap gap-2">
      {pills.map(([label, value, tone]) => (
        <li key={label}><StatusBadge tone={tone} className="tabular-nums">{t(label)} {formatNumber(value, locale)}</StatusBadge></li>
      ))}
    </ul>
  );
}

function Issues({ title, issues, result, tone }: { title: string; issues: OrderImportIssue[]; result: OrderImportResult; tone: "danger" | "warning" }) {
  const t = useTranslations("orderImport.ui");
  const tIssue = useTranslations("orderImport.issue");
  const tField = useTranslations("orderImport.field");
  const locale = useLocale();
  if (issues.length === 0) return null;
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <ul className="divide-y rounded-md border text-sm">
        {issues.slice(0, ISSUES_SHOWN).map((issue, i) => {
          const field = issue.field ?? "row";
          const short = issue.field === "quantity" ? result.shortages.filter((s) => s.row === issue.row && s.code === issue.code) : [];
          return (
            <li key={i} className="space-y-0.5 px-3 py-2">
              <p className="text-xs tabular-nums text-muted-foreground">{t("rowField", { row: issue.row, field: tField.has(field as "row") ? tField(field as "row") : field })}</p>
              <p className={tone === "danger" ? "text-destructive" : "text-amber-800 dark:text-amber-300"}>{tIssue.has(issue.code as "required") ? tIssue(issue.code as "required") : issue.code}</p>
              {short.map((s) => (
                <p key={s.productId} className="text-xs tabular-nums">{t("shortage", { sku: s.sku, needed: formatNumber(s.needed, locale), left: formatNumber(s.left, locale) })}</p>
              ))}
            </li>
          );
        })}
      </ul>
      {issues.length > ISSUES_SHOWN ? <p className="text-xs tabular-nums text-muted-foreground">{t("more", { count: issues.length - ISSUES_SHOWN })}</p> : null}
    </section>
  );
}

function Skipped({ result }: { result: OrderImportResult }) {
  const t = useTranslations("orderImport.ui");
  const tSkip = useTranslations("orderImport.skip");
  if (result.skipped.length === 0) return null;
  return (
    <section aria-label={t("skippedTitle")} className="space-y-2">
      <h3 className="text-sm font-medium">{t("skippedTitle")}</h3>
      <ul className="divide-y rounded-md border text-sm">
        {result.skipped.slice(0, ISSUES_SHOWN).map((s) => (
          <li key={s.row} className="flex flex-wrap justify-between gap-2 px-3 py-2">
            <span className="break-all tabular-nums">{t("rowRef", { row: s.row, ref: s.ref })}</span>
            <span className="text-muted-foreground">{tSkip(s.reason)}</span>
          </li>
        ))}
      </ul>
      {result.skipped.length > ISSUES_SHOWN ? <p className="text-xs tabular-nums text-muted-foreground">{t("more", { count: result.skipped.length - ISSUES_SHOWN })}</p> : null}
    </section>
  );
}

function OrdersTable({ result }: { result: OrderImportResult }) {
  const t = useTranslations("orderImport.ui");
  const tOrders = useTranslations("orders");
  const locale = useLocale();
  if (result.orders.length === 0) return null;
  return (
    <section aria-label={t("ordersTitle")} className="space-y-2">
      <h3 className="text-sm font-medium">{t("ordersTitle")}</h3>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("colRef")}</TableHead>
              <TableHead>{t("colStatus")}</TableHead>
              <TableHead>{t("colRows")}</TableHead>
              <TableHead className="text-right">{t("colItems")}</TableHead>
              <TableHead>{t("colCustomer")}</TableHead>
              <TableHead>{t("colDate")}</TableHead>
              <TableHead>{t("colPayment")}</TableHead>
              <TableHead className="text-right">{t("colTotal")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.orders.slice(0, ORDERS_SHOWN).map((o) => (
              <TableRow key={o.ref}>
                <TableCell className="whitespace-nowrap font-mono tabular-nums">
                  {o.ref}
                  {o.existingOrder ? (
                    <Link href={`/orders?orderId=${o.existingOrder.id}`} target="_blank" rel="noopener" prefetch={false} className="flex min-h-11 items-center text-xs underline underline-offset-2">{t("openExisting", { number: o.existingOrder.number })}</Link>
                  ) : null}
                </TableCell>
                <TableCell><StatusBadge tone={o.status === "ready" ? "success" : "danger"}>{t(o.status === "ready" ? "statusReady" : "statusError")}</StatusBadge></TableCell>
                <TableCell className="tabular-nums">{o.rows.join(", ")}</TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(o.lineCount, locale)}</TableCell>
                <TableCell className="min-w-32">{o.customerName ?? "—"}</TableCell>
                <TableCell className="whitespace-nowrap tabular-nums">{formatDate(o.orderDate, locale, "UTC")}</TableCell>
                <TableCell className="whitespace-nowrap">{tOrders(`pay.${o.paymentType}`)}</TableCell>
                <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(o.grandTotal, result.summary.currency, locale)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {result.orders.length > ORDERS_SHOWN ? <p className="text-xs tabular-nums text-muted-foreground">{t("more", { count: result.orders.length - ORDERS_SHOWN })}</p> : null}
    </section>
  );
}
