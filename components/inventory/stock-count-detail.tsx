"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { stockCountSaveSchema } from "@/lib/inventory/schemas";
import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { approveStockCountAction, cancelStockCountAction, saveStockCountLinesAction, submitStockCountAction } from "@/app/(dashboard)/inventory/counts/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { ProductBatchFields } from "@/components/inventory/batch-fields";
import { CountStatusBadge } from "@/components/inventory/count-status-badge";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { toastSuccess } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDate, formatDateTime, formatNumber } from "@/lib/format";
import { batchRowsPayload, newBatchRow, plainQuantity, unitsOrNull } from "@/lib/inventory/batch-rows";
import { countSummary, countVariance } from "@/lib/inventory/counts";
import type { StockCountDetailDTO, StockCountLineDTO } from "@/lib/inventory/dto";
import { COUNT_LINES_PER_SAVE, type StockCountSaveInput } from "@/lib/inventory/schemas";
import { cn } from "@/lib/utils";

/** `seen`: the stock on hand on screen when the quantity was typed; null = only the reason changed. */
type Edit = { counted: string; reason: string; seen: string | null };
type Show = "all" | "uncounted" | "different" | "moved";
const PAGE = 100;
const isQuantity = (value: string) => {
  const units = unitsOrNull(value);
  return units !== null && units >= BigInt(0);
};

/** Count sheet of one session. Units only: no cost or value reaches this page for any role. */
export function StockCountDetail({ count, canApprove, timeZone }: { count: StockCountDetailDTO; canApprove: boolean; timeZone: string }) {
  const t = useTranslations("stockCounts");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("errors");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  /** Lines whose typed quantity the server didn't take, because stock moved or someone else counted meanwhile. */
  const [refused, setRefused] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"uncounted" | "cancel" | "approve" | null>(null);
  const [find, setFind] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [limit, setLimit] = useState(PAGE);
  const approveKey = useRef(newIdempotencyKey());
  const topRef = useRef<HTMLDivElement>(null);
  const shown = error ?? notice;
  useEffect(() => {
    // The buttons sit at the bottom of a long list; the answer is at the top.
    if (shown) topRef.current?.scrollIntoView({ block: "center" });
  }, [shown]);

  const open = count.status !== "posted" && count.status !== "cancelled";
  const editOf = (line: StockCountLineDTO): Edit =>
    edits[line.id] ?? { counted: line.countedQty === null ? "" : plainQuantity(line.countedQty), reason: line.reason ?? "", seen: null };
  const dirty = Object.keys(edits).length;
  const leaveText = t("leaveUnsaved", { count: dirty });
  useEffect(() => {
    if (dirty === 0) return;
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
  }, [dirty, leaveText]);
  const live = count.lines.map((line) => {
    const { counted: typed, seen } = editOf(line);
    const counted = typed.trim();
    // A saved quantity is measured against the stock it was counted next to.
    return { expectedQty: seen ?? line.expectedQty, countedQty: isQuantity(counted) ? counted : null };
  });
  const summary = countSummary(live);
  // Approval only looks at counted lines, so once submitted the others need no recount.
  const needsRecount = (line: StockCountLineDTO) => open && (refused.includes(line.id) || (line.stockMoved && (count.status !== "pending_approval" || line.countedQty !== null)));
  const moved = count.lines.filter(needsRecount);

  const needle = find.trim().toLowerCase();
  const matches = count.lines.filter((line, index) => {
    if (needle && ![line.sku, line.name, line.barcode ?? "", line.batch?.batchNumber ?? ""].some((text) => text.toLowerCase().includes(needle))) return false;
    // A line being typed in stays put, whatever the filter says about its new value.
    if (edits[line.id]) return true;
    if (show === "uncounted") return live[index]!.countedQty === null;
    if (show === "moved") return needsRecount(line);
    if (show === "different") {
      const variance = countVariance(live[index]!.expectedQty, live[index]!.countedQty);
      return variance !== null && Number(variance) !== 0;
    }
    return true;
  });

  function setLine(line: StockCountLineDTO, patch: Partial<Omit<Edit, "seen">>) {
    // Only a quantity is a recount: a note on a moved line leaves its old quantity what it was.
    const recount = patch.counted !== undefined ? { seen: line.onHandQty } : {};
    const next = { ...editOf(line), ...patch, ...recount };
    // Back to what is stored: nothing to save (a moved line stays, that is the confirmation).
    const same = !line.stockMoved && !refused.includes(line.id) && next.counted === (line.countedQty === null ? "" : plainQuantity(line.countedQty)) && next.reason === (line.reason ?? "");
    setEdits((prev) => {
      const rest = Object.fromEntries(Object.entries(prev).filter(([id]) => id !== line.id));
      return same ? rest : { ...rest, [line.id]: next };
    });
  }

  const undoLine = (id: string) => setEdits((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)));

  /** A lost reply leaves the count as it is or as it was sent: every step here is safe to try again. */
  async function call<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (err) {
      console.error("[stock-count] request failed", err);
      setError(tErrors("noReply"));
      return null;
    }
  }
  function fail(result: ActionFailure) {
    setError(message(result));
    // Someone else moved the count on, or stock moved: show the current state next to the message.
    if (result.error === "stock_count_state" || result.error === "stale") router.refresh();
  }

  /** Saves typed lines in blocks; returns the version to continue with, or null when something needs attention. */
  async function saveEdits(): Promise<string | null> {
    const lines: StockCountSaveInput["lines"] = [];
    for (const line of count.lines) {
      const edit = edits[line.id];
      if (!edit) continue;
      if (!isQuantity(edit.counted.trim())) {
        setError(t(edit.counted.trim() === "" ? "missingQuantity" : "badQuantity", { sku: line.sku }));
        return null;
      }
      lines.push({ lineId: line.id, countedQty: edit.counted.trim(), reason: edit.reason.trim() || null, seenQty: edit.seen });
    }
    let version = count.updatedAt;
    const movedNow: string[] = [];
    for (let from = 0; from < lines.length; from += COUNT_LINES_PER_SAVE) {
      const block = lines.slice(from, from + COUNT_LINES_PER_SAVE);
      const result = await call(() => saveStockCountLinesAction({ sessionId: count.id, lines: block }));
      if (!result) return null;
      if (!result.ok) {
        fail(result);
        return null;
      }
      version = result.data.updatedAt;
      movedNow.push(...result.data.movedLineIds);
      const saved = new Set(block.map((l) => l.lineId));
      setRefused((prev) => [...prev.filter((id) => !saved.has(id)), ...result.data.movedLineIds]);
      setEdits((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !saved.has(id))));
    }
    if (movedNow.length > 0) {
      setError(t("movedOnSave", { count: movedNow.length }));
      setShow("moved");
      router.refresh();
      return null;
    }
    return version;
  }

  function clearMessages() {
    setError(null);
    setNotice(null);
  }

  function save() {
    clearMessages();
    startTransition(async () => {
      if ((await saveEdits()) === null) return;
      toastSuccess(t("saved"));
      router.refresh();
    });
  }

  function submit(allowUncounted: boolean) {
    clearMessages();
    setDialog(null);
    startTransition(async () => {
      const version = await saveEdits();
      if (version === null) return;
      const result = await call(() => submitStockCountAction({ sessionId: count.id, expectedUpdatedAt: version, allowUncounted }));
      if (!result) return;
      if (!result.ok) return fail(result);
      setNotice(t("submitted"));
      router.refresh();
    });
  }

  function approve() {
    clearMessages();
    setDialog(null);
    startTransition(async () => {
      const result = await call(() => approveStockCountAction({ sessionId: count.id, expectedUpdatedAt: count.updatedAt, idempotencyKey: approveKey.current }));
      if (!result) return;
      if (!result.ok) {
        if (result.detail === "stock_moved") setShow("moved");
        return fail(result);
      }
      approveKey.current = newIdempotencyKey();
      setNotice(
        t(result.data.countedByApprover ? "postedOwnCount" : "posted", {
          lines: result.data.adjustedLines,
          added: formatNumber(result.data.unitsAdded, locale),
          removed: formatNumber(result.data.unitsRemoved, locale),
        })
      );
      router.refresh();
    });
  }

  function cancel(reason: string) {
    clearMessages();
    setDialog(null);
    startTransition(async () => {
      const result = await call(() => cancelStockCountAction({ sessionId: count.id, expectedUpdatedAt: count.updatedAt, reason }));
      if (!result) return;
      if (!result.ok) return fail(result);
      setEdits({});
      setNotice(t("cancelled"));
      router.refresh();
    });
  }

  const at = (iso: string | null) => formatDateTime(iso, locale, timeZone);
  const steps = [
    { label: t("started"), at: count.createdAt, by: count.createdByName },
    { label: t("submittedLabel"), at: count.submittedAt, by: count.submittedByName },
    { label: t("postedLabel"), at: count.postedAt, by: count.approvedByName },
    { label: t("cancelledLabel"), at: count.cancelledAt, by: null },
  ].filter((step) => step.at !== null);

  return (
    <div className="space-y-4">
      <header className="space-y-2">
        <Link href="/inventory/counts" className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline-offset-2 hover:underline">{t("back")}</Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-base font-semibold tabular-nums">{count.countNumber}</h1>
          <CountStatusBadge status={count.status} />
          <span className="font-mono text-sm tabular-nums text-muted-foreground">{count.warehouseCode}{count.binCode ? ` · ${count.binCode}` : ""}</span>
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
          {steps.map((step) => <li key={step.label}>{step.label}: {at(step.at)}{step.by ? ` · ${step.by}` : ""}</li>)}
        </ul>
        {count.notes ? <p className="text-sm">{count.notes}</p> : null}
        {count.cancelReason ? <p className="text-sm">{t("cancelReasonShown", { reason: count.cancelReason })}</p> : null}
      </header>

      <div ref={topRef} className="space-y-3">
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {notice ? <Alert variant="success">{notice}</Alert> : null}
        {open && moved.length > 0 ? (
          <Alert className="flex flex-wrap items-center justify-between gap-2 border-amber-600/40 text-amber-800 dark:text-amber-300">
            <span className="tabular-nums">{t("movedBanner", { count: moved.length })}</span>
            {show !== "moved" ? <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setShow("moved")}>{t("showMoved")}</Button> : null}
          </Alert>
        ) : null}
        {count.status === "pending_approval" ? <Alert>{t(canApprove ? "pendingApprover" : "pendingCounter")}</Alert> : null}
      </div>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-md border bg-border text-sm sm:grid-cols-4">
        {(
          [
            ["counted", `${formatNumber(summary.counted, locale)} / ${formatNumber(summary.lines, locale)}`],
            ["differences", formatNumber(summary.linesWithVariance, locale)],
            ["unitsAdded", formatNumber(summary.unitsAdded, locale)],
            ["unitsRemoved", formatNumber(summary.unitsRemoved, locale)],
          ] as const
        ).map(([label, value]) => (
          <div key={label} className="bg-background p-3">
            <dt className="text-xs text-muted-foreground">{t(label)}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="cnt-find">{t("find")}</Label>
          <Input
            id="cnt-find"
            value={find}
            autoComplete="off"
            className="min-h-11 font-mono"
            onChange={(e) => { setFind(e.target.value); setLimit(PAGE); }}
            onKeyDown={(e) => {
              // A scanner sends Enter: jump to the quantity of the line it found.
              if (e.key !== "Enter") return;
              e.preventDefault();
              if (matches[0]) document.getElementById(`cnt-qty-${matches[0].id}`)?.focus();
            }}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cnt-show">{t("show")}</Label>
          <NativeSelect id="cnt-show" className="min-h-11" value={show} onChange={(e) => { setShow(e.target.value as Show); setLimit(PAGE); }}>
            {(["all", "uncounted", "different", "moved"] as const).map((s) => <option key={s} value={s}>{t(`filter.${s}`)}</option>)}
          </NativeSelect>
        </div>
      </div>

      {open ? <p className="text-sm text-muted-foreground">{t("whatToCount")}</p> : null}
      <fieldset disabled={pending || !open} className="min-w-0">
        <legend className="sr-only">{t("linesLegend")}</legend>
        {matches.length === 0 ? <p className="rounded-md border p-4 text-sm text-muted-foreground">{t("noLines")}</p> : (
          <ul className="divide-y rounded-md border">
            {matches.slice(0, limit).map((line) => (
              <CountLine key={line.id} line={line} edit={editOf(line)} edited={edits[line.id] !== undefined} open={open} recountNeeded={needsRecount(line)} onChange={(patch) => setLine(line, patch)} onUndo={() => undoLine(line.id)} />
            ))}
          </ul>
        )}
      </fieldset>
      {matches.length > limit ? (
        <Button type="button" variant="outline" className="min-h-11 w-full cursor-pointer" onClick={() => setLimit((n) => n + PAGE)}>
          {t("showMore", { shown: limit, total: matches.length })}
        </Button>
      ) : null}

      {open ? <FoundItem isCounted={(hit, batch) => count.lines.some((l) => l.productId === hit.id && (l.batch === null || l.batch.id === batch?.batchId || (l.batch.batchNumber.toLowerCase() === batch?.batchNumber?.toLowerCase() && l.batch.expiryDate === batch.expiryDate)) && (l.countedQty !== null || edits[l.id] !== undefined))} onListed={(sku) => { setShow("all"); setFind(sku); router.refresh(); }} sessionId={count.id} warehouseId={count.warehouseId} disabled={pending} onSaved={() => { clearMessages(); router.refresh(); }} /> : null}

      {open ? (
        <div data-form-actions className="sticky bottom-0 z-[45] -mx-1 flex flex-wrap items-center justify-end gap-2 border-t bg-background px-1 py-3">
          {dirty > 0 ? <p role="status" className="mr-auto text-xs tabular-nums text-muted-foreground">{t("unsaved", { count: dirty })}</p> : null}
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => setDialog("cancel")}>{t("cancelCount")}</Button>
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending || dirty === 0} onClick={save}>{pending ? tCommon("saving") : t("save")}</Button>
          {count.status !== "pending_approval" || dirty > 0 ? (
            <Button type="button" className="min-h-11 cursor-pointer" disabled={pending || summary.counted === 0} onClick={() => (summary.uncounted > 0 ? setDialog("uncounted") : submit(false))}>{t("submit")}</Button>
          ) : canApprove ? (
            <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => setDialog("approve")}>{t("approve")}</Button>
          ) : null}
        </div>
      ) : null}

      <Dialog open={dialog !== null} onOpenChange={(next) => !next && setDialog(null)}>
        <DialogContent className="p-5">
          {dialog === "cancel" ? <CancelForm onCancelled={cancel} onClose={() => setDialog(null)} /> : (
            <div className="space-y-4">
              <DialogTitle className="text-base font-semibold">{t(dialog === "approve" ? "approveTitle" : "uncountedTitle")}</DialogTitle>
              <DialogDescription className="text-sm tabular-nums text-muted-foreground">
                {dialog === "approve"
                  ? t("approveBody", { lines: summary.linesWithVariance, added: formatNumber(summary.unitsAdded, locale), removed: formatNumber(summary.unitsRemoved, locale) })
                  : t("uncountedBody", { count: summary.uncounted })}
              </DialogDescription>
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setDialog(null)}>{tCommon("back")}</Button>
                <Button type="button" className="min-h-11 cursor-pointer" onClick={() => (dialog === "approve" ? approve() : submit(true))}>{t(dialog === "approve" ? "approveConfirm" : "submitAnyway")}</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CountLine({ line, edit, edited, open, recountNeeded, onChange, onUndo }: { line: StockCountLineDTO; edit: Edit; edited: boolean; open: boolean; recountNeeded: boolean; onChange: (patch: Partial<Omit<Edit, "seen">>) => void; onUndo: () => void }) {
  const t = useTranslations("stockCounts");
  const locale = useLocale();
  const counted = edit.counted.trim();
  const invalid = counted !== "" && !isQuantity(counted);
  // Typed next to the stock of this moment = counted again.
  const recount = recountNeeded && edit.seen !== line.onHandQty;
  const expected = edit.seen ?? line.expectedQty;
  const variance = invalid ? null : countVariance(expected, counted === "" ? null : counted);
  const units = Number(variance ?? 0);
  const name = line.batch ? `${line.sku} ${line.batch.batchNumber}` : line.sku;

  return (
    <li className={cn("grid gap-3 p-3 text-sm md:grid-cols-[minmax(0,1.6fr)_5rem_8rem_7rem_minmax(0,1fr)] md:items-start", recount && "bg-amber-50 dark:bg-amber-950/40")}>
      <div className="min-w-0 space-y-1">
        <p className="font-mono tabular-nums">{line.sku}</p>
        <p className="text-xs text-muted-foreground">{line.name}</p>
        {line.batch ? (
          <p className="text-xs tabular-nums">
            <span className="break-all font-mono">{line.batch.batchNumber}</span>{" "}
            <span className="text-muted-foreground">{t("batchExpires", { date: formatDate(line.batch.expiryDate, locale, "UTC") })}</span>
          </p>
        ) : null}
        {recount ? <p className="text-xs font-medium text-amber-800 dark:text-amber-300">{t("movedLine")}</p> : null}
      </div>
      <p className="flex justify-between gap-2 md:block">
        <span className="text-xs text-muted-foreground">{t("expected")}</span>
        <span className="tabular-nums md:block">{formatNumber(expected, locale)} <span className="text-xs text-muted-foreground">{line.uom}</span></span>
      </p>
      <div className="space-y-1">
        {open ? (
          <>
            <Label htmlFor={`cnt-qty-${line.id}`} className="text-xs">{t("countedQty")}</Label>
            <Input
              id={`cnt-qty-${line.id}`}
              aria-label={t("countedFor", { item: name })}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? `cnt-qty-${line.id}-error` : undefined}
              inputMode="decimal"
              autoComplete="off"
              className="min-h-11 text-right tabular-nums"
              value={edit.counted}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => onChange({ counted: e.target.value })}
              onKeyDown={(e) => {
                // Ready for the next scan.
                if (e.key !== "Enter") return;
                e.preventDefault();
                const next = document.getElementById("cnt-find");
                if (next instanceof HTMLInputElement) { next.focus(); next.select(); }
              }}
            />
            {invalid ? <p id={`cnt-qty-${line.id}-error`} className="text-xs text-destructive" role="alert">{t("badNumber")}</p> : null}
            {recount && counted !== "" ? (
              <Button type="button" variant="outline" size="sm" className="h-auto min-h-11 w-full cursor-pointer whitespace-normal" aria-label={t("confirmRecountFor", { item: name })} onClick={() => onChange({ counted: edit.counted })}>{t("confirmRecount")}</Button>
            ) : null}
            {edited ? <Button type="button" variant="ghost" size="sm" className="min-h-11 w-full cursor-pointer" aria-label={t("undoFor", { item: name })} onClick={onUndo}>{t("undo")}</Button> : null}
          </>
        ) : (
          <p className="flex justify-between gap-2 md:block">
            <span className="text-xs text-muted-foreground">{t("countedQty")}</span>
            <span className="tabular-nums md:block">{formatNumber(line.countedQty, locale)}</span>
          </p>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 md:block md:space-y-1">
        <span className="text-xs text-muted-foreground">{t("variance")}</span>
        <span className="block">
          {variance === null ? (
            <StatusBadge tone="neutral">{t("notCounted")}</StatusBadge>
          ) : (
            <StatusBadge tone={units === 0 ? "success" : units > 0 ? "info" : "danger"} className="tabular-nums">{units > 0 ? "+" : ""}{formatNumber(variance, locale)}</StatusBadge>
          )}
        </span>
      </div>
      {open ? (
        <div className="space-y-1">
          <Label htmlFor={`cnt-reason-${line.id}`} className="text-xs">{t("reasonOptional")}</Label>
          <Input id={`cnt-reason-${line.id}`} aria-label={t("reasonFor", { item: name })} maxLength={200} autoComplete="off" className="min-h-11" value={edit.reason} onChange={(e) => onChange({ reason: e.target.value })} />
        </div>
      ) : (
        <p className="min-w-0 break-words text-xs text-muted-foreground">{line.reason}</p>
      )}
    </li>
  );
}

/** Something on the shelf that the list does not have, or a batch nobody booked in. */
type FoundBatch = { batchId?: string | null; batchNumber?: string | null; expiryDate?: string | null };

function FoundItem({ isCounted, onListed, sessionId, warehouseId, disabled, onSaved }: { isCounted: (hit: ProductSearchHit, batch?: FoundBatch) => boolean; onListed: (sku: string) => void; sessionId: string; warehouseId: string; disabled: boolean; onSaved: () => void }) {
  const t = useTranslations("stockCounts");
  const tErrors = useTranslations("errors");
  const id = useId();
  const [pending, startTransition] = useTransition();
  const [hit, setHit] = useState<ProductSearchHit | null>(null);
  const [quantity, setQuantity] = useState("");
  const [rows, setRows] = useState(() => [newBatchRow()]);
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "stock-count-found", labels: { lines: t("foundTitle") } });

  function pick(next: ProductSearchHit | null) {
    setHit(next);
    setQuantity("");
    setRows([newBatchRow()]);
    setError(null);
    fields.clear();
  }

  function add() {
    if (!hit) return;
    setError(null);
    const lines = hit.trackExpiry
      ? batchRowsPayload(rows, "").map(({ quantity: countedQty, ...batch }) => ({ productId: hit.id, ...batch, countedQty }))
      : [{ productId: hit.id, countedQty: quantity.trim() }];
    // Saving would replace what was counted before, not add to it.
    if (hit.trackExpiry ? lines.some((line) => isCounted(hit, line)) : isCounted(hit)) {
      setError(t("foundListed", { sku: hit.sku }));
      onListed(hit.sku);
      return;
    }
    const input = { sessionId, lines };
    if (!fields.validate(stockCountSaveSchema, input)) return;
    startTransition(async () => {
      try {
        const result = await saveStockCountLinesAction(input);
        if (!result.ok) {
          setError(fields.report(result));
          if (result.detail === "already_counted") onListed(hit.sku);
          return;
        }
        fields.saved(t("foundSaved", { sku: hit.sku }));
        onSaved();
        pick(null);
      } catch (err) {
        console.error("[stock-count] found item failed", err);
        setError(tErrors("noReply"));
      }
    });
  }

  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3 rounded-md border p-3">
      <h2 id={`${id}-title`} className="text-sm font-medium">{t("foundTitle")}</h2>
      <ErrorForm form={fields} onSubmit={(e) => e.preventDefault()}>
      <fieldset disabled={pending || disabled} className="min-w-0 space-y-3">
        <SkuCombobox label={t("foundSearch")} purpose="stock" warehouseId={warehouseId} excludeBundles onPick={pick} />
        {hit ? (
          <>
            <p className="text-sm"><span className="font-mono tabular-nums">{hit.sku}</span> · {hit.name}</p>
            {hit.trackExpiry ? (
              <ProductBatchFields id={`${id}-batch`} productId={hit.id} warehouseId={warehouseId} rows={rows} field="lines" quantityField="countedQty" onChange={setRows} allowNew warnExpired hint={t("foundBatchHint")} />
            ) : (
              <div className="space-y-1.5 sm:max-w-48">
                <Label htmlFor={`${id}-qty`}>{t("countedQty")}</Label>
                <Input id={`${id}-qty`} data-field="lines.0.countedQty" inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
              </div>
            )}
            {error ? <Alert variant="destructive">{error}</Alert> : null}
            <FormFieldError form={fields} name="lines" />
            <div data-form-actions className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => pick(null)}>{t("foundDiscard")}</Button>
              <Button type="button" className="min-h-11 cursor-pointer" onClick={add}>{t("foundAdd")}</Button>
            </div>
          </>
        ) : null}
      </fieldset>
      </ErrorForm>
    </section>
  );
}

function CancelForm({ onCancelled, onClose }: { onCancelled: (reason: string) => void; onClose: () => void }) {
  const t = useTranslations("stockCounts");
  const tCommon = useTranslations("common");
  const [reason, setReason] = useState("");
  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length >= 3) onCancelled(reason.trim()); }}>
      <DialogTitle className="text-base font-semibold">{t("cancelTitle")}</DialogTitle>
      <DialogDescription className="text-sm text-muted-foreground">{t("cancelBody")}</DialogDescription>
      <div className="space-y-1.5">
        <Label htmlFor="cnt-cancel-reason">{t("cancelReason")}</Label>
        <Textarea id="cnt-cancel-reason" rows={2} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={onClose}>{tCommon("back")}</Button>
        <Button type="submit" variant="destructive" className="min-h-11 cursor-pointer" disabled={reason.trim().length < 3}>{t("cancelCount")}</Button>
      </div>
    </form>
  );
}
