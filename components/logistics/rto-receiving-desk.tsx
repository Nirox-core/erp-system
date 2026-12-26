"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState, useTransition } from "react";

import { receiveRtoAction } from "@/app/(dashboard)/logistics/actions";
import { ComboBadge } from "@/components/catalog/combo-badge";
import { BatchFields } from "@/components/inventory/batch-fields";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { ShipmentStatusBadge } from "@/components/logistics/logistics-badges";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { bucketRowsPayload, newBatchRow, plainQuantity, unitsOrNull, type BatchBucket, type BatchRow } from "@/lib/inventory/batch-rows";
import { toScaled } from "@/lib/marketplace/decimal";
import { formatUnits, mulUnits } from "@/lib/money/decimal";
import type { RtoCandidateDto, RtoCandidateItemDto } from "@/lib/logistics/dto";

type LineMode = "component" | "set";

type QtyRow = { good: string; damaged: string };

/** Parse a typed quantity; null when it is not a non-negative decimal (never throws during render). */
function parseQty(value: string): bigint | null {
  try {
    const scaled = toScaled(value.trim() === "" ? "0" : value);
    return scaled < BigInt(0) ? null : scaled;
  } catch {
    return null;
  }
}

/** good + damaged against remaining: "invalid" | "over" | null. */
function checkQty(q: QtyRow, remaining: string): "invalid" | "over" | null {
  const good = parseQty(q.good);
  const damaged = parseQty(q.damaged);
  const rem = parseQty(remaining);
  if (good === null || damaged === null || rem === null) return "invalid";
  return good + damaged > rem ? "over" : null;
}

export function RtoReceivingDesk({
  candidate,
  scannedAwb,
}: {
  candidate: RtoCandidateDto | null;
  scannedAwb: string | null;
}) {
  const t = useTranslations("logistics");
  const scanRef = useRef<HTMLInputElement>(null);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-base font-semibold">{t("rtoTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("rtoSubtitle")}</p>
      </div>
      <ScanForm inputRef={scanRef} />
      {scannedAwb && !candidate ? <Alert variant="destructive">{t("rtoNotFound", { awb: scannedAwb })}</Alert> : null}
      {/* Keyed by parcel: quantities, short-close and messages never carry over to the next scan. */}
      {candidate ? <Parcel key={candidate.awb} candidate={candidate} onReceived={() => scanRef.current?.focus()} /> : null}
    </div>
  );
}

function defaultModes(items: RtoCandidateItemDto[]): Record<string, LineMode> {
  const out: Record<string, LineMode> = {};
  for (const line of items) {
    out[line.orderItemId] = line.isBundle && line.components.length > 0 ? "component" : "set";
  }
  return out;
}

function Parcel({ candidate, onReceived }: { candidate: RtoCandidateDto; onReceived: () => void }) {
  const t = useTranslations("logistics");
  const tBatches = useTranslations("batches");
  const message = useActionMessage();
  const fieldMessages = useFieldMessages();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const idem = useRef<string | null>(null);
  if (idem.current === null) idem.current = newIdempotencyKey();
  const [lineQty, setLineQty] = useState<Record<string, QtyRow>>({});
  const [componentQty, setComponentQty] = useState<Record<string, QtyRow>>({});
  const [lineModes, setLineModes] = useState<Record<string, LineMode>>(() => defaultModes(candidate.items));
  const [localError, setLocalError] = useState<string | null>(null);
  /** Batches the user named, per product; until then the rows follow the quantities typed above. */
  const [batchRows, setBatchRows] = useState<Record<string, BatchRow[]>>({});
  const [batchErrors, setBatchErrors] = useState<string[] | undefined>(undefined);

  const ensureLine = (id: string) => lineQty[id] ?? { good: "0", damaged: "0" };
  const ensureComp = (id: string) => componentQty[id] ?? { good: "0", damaged: "0" };

  function setMode(orderItemId: string, mode: LineMode) {
    setLineModes((prev) => ({ ...prev, [orderItemId]: mode }));
    if (mode === "component") {
      setLineQty((prev) => {
        const next = { ...prev };
        delete next[orderItemId];
        return next;
      });
    } else {
      setComponentQty((prev) => {
        const next = { ...prev };
        for (const line of candidate.items) {
          if (line.orderItemId !== orderItemId) continue;
          for (const c of line.components) delete next[c.componentId];
        }
        return next;
      });
    }
  }

  const validationError = useMemo(() => {
    for (const line of candidate.items) {
      const mode = lineModes[line.orderItemId] ?? "set";
      if (mode === "component" && line.components.length > 0) {
        for (const c of line.components) {
          const bad = checkQty(ensureComp(c.componentId), c.remaining);
          if (bad) return bad === "over" ? t("rtoComponentOver") : t("rtoQtyInvalid");
        }
      } else {
        const bad = checkQty(ensureLine(line.orderItemId), line.remaining);
        if (bad) return bad === "over" ? t("rtoComponentOver") : t("rtoQtyInvalid");
      }
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ensure* reads latest state via closure on submit; preview uses deps
  }, [candidate.items, lineModes, lineQty, componentQty, t]);

  /** Units coming back per product with expiry tracking, whichever way its lines were graded. */
  const tracked = (() => {
    const out = new Map<string, { sku: string; available: bigint; damaged: bigint }>();
    const add = (productId: string, sku: string, q: QtyRow, perSet: string) => {
      const times = unitsOrNull(perSet) ?? BigInt(0);
      const entry = out.get(productId) ?? { sku, available: BigInt(0), damaged: BigInt(0) };
      entry.available += mulUnits(unitsOrNull(q.good || "0") ?? BigInt(0), times);
      entry.damaged += mulUnits(unitsOrNull(q.damaged || "0") ?? BigInt(0), times);
      out.set(productId, entry);
    };
    for (const line of candidate.items) {
      const perComponent = (lineModes[line.orderItemId] ?? "set") === "component" && line.components.length > 0;
      if (line.trackExpiry && line.productId) add(line.productId, line.sku ?? line.name, ensureLine(line.orderItemId), "1");
      for (const c of line.components) {
        if (!c.trackExpiry) continue;
        if (perComponent) add(c.productId, c.sku, ensureComp(c.componentId), "1");
        else add(c.productId, c.sku, ensureLine(line.orderItemId), c.qtyPerBundle);
      }
    }
    return [...out].filter(([, e]) => e.available > BigInt(0) || e.damaged > BigInt(0));
  })();

  function rowsFor(productId: string, units: { available: bigint; damaged: bigint }): BatchRow[] {
    const named = batchRows[productId];
    if (named) return named;
    const shipped = candidate.batches.filter((b) => b.productId === productId);
    return (["available", "damaged"] as const)
      .filter((bucket: BatchBucket) => units[bucket] > BigInt(0))
      .map((bucket) => ({
        ...newBatchRow({ bucket, quantity: formatUnits(units[bucket]), batchId: shipped.length === 1 ? shipped[0]!.id : "" }),
        key: `${productId}-${bucket}`,
      }));
  }

  /** Damaged units may go without a batch: the server then uses the ones the order shipped. */
  function buildBatches() {
    return tracked.flatMap(([productId, units]) => {
      const rows = rowsFor(productId, units);
      const skipDamaged = !rows.some((r) => r.bucket === "damaged" && (r.batchId || r.batchNumber.trim() || r.expiryDate)) && candidate.batches.some((b) => b.productId === productId);
      return bucketRowsPayload(rows.filter((r) => !(skipDamaged && r.bucket === "damaged"))).map((b) => ({ ...b, productId }));
    });
  }

  function buildPayload(): { orderItemId: string; componentId?: string | null; availableQty: string; damagedQty: string }[] {
    const items: { orderItemId: string; componentId?: string | null; availableQty: string; damagedQty: string }[] = [];
    for (const line of candidate.items) {
      const mode = lineModes[line.orderItemId] ?? "set";
      if (mode === "component" && line.components.length > 0) {
        for (const c of line.components) {
          const q = ensureComp(c.componentId);
          if (q.good !== "0" || q.damaged !== "0") {
            items.push({
              orderItemId: line.orderItemId,
              componentId: c.componentId,
              availableQty: q.good || "0",
              damagedQty: q.damaged || "0",
            });
          }
        }
      } else {
        const q = ensureLine(line.orderItemId);
        if (q.good !== "0" || q.damaged !== "0") {
          items.push({
            orderItemId: line.orderItemId,
            availableQty: q.good || "0",
            damagedQty: q.damaged || "0",
          });
        }
      }
    }
    return items;
  }

  const call = useActionCall(setError);
  function onReceive(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!candidate.receivable) return;
    const form = e.currentTarget;
    setError(null);
    setNotice(null);
    setLocalError(null);
    setBatchErrors(undefined);
    if (validationError) {
      setLocalError(validationError);
      return;
    }
    const items = buildPayload();
    startTransition(async () => {
      const res = await call(() => receiveRtoAction({
        awb: candidate.awb,
        items,
        batches: buildBatches(),
        closeShort: fdGet(form, "closeShort") === "on",
        reason: fdGet(form, "reason") || null,
        creditNoteId: null,
        idempotencyKey: (idem.current ??= newIdempotencyKey()),
      }));
      if (!res) return;
      if (!res.ok) {
        setError(message(res));
        setBatchErrors(res.fieldErrors?.batches);
        return;
      }
      idem.current = newIdempotencyKey();
      setLineQty({});
      setComponentQty({});
      setBatchRows({});
      setLineModes(defaultModes(candidate.items));
      form.reset();
      setNotice(t("rtoReceived"));
      router.refresh();
      onReceived();
    });
  }

  return (
    <div className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-all font-mono text-lg tabular-nums">{candidate.awb}</span>
        <ShipmentStatusBadge status={candidate.status} />
        <span className="text-sm text-muted-foreground tabular-nums">{[candidate.orderNumber, candidate.carrier].filter(Boolean).join(" · ")}</span>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {localError ? <Alert variant="destructive">{localError}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {!candidate.receivable ? (
        <Alert>{t("rtoNotReceivable", { status: t(`status.${candidate.status}`) })}</Alert>
      ) : (
        <form onSubmit={onReceive} className="space-y-3" noValidate>
          <fieldset disabled={pending} className="min-w-0 space-y-3">
            <ul className="divide-y text-sm">
              {candidate.items.map((line) => (
                <RtoLine
                  key={line.orderItemId}
                  line={line}
                  mode={lineModes[line.orderItemId] ?? "set"}
                  onModeChange={(m) => setMode(line.orderItemId, m)}
                  lineQty={ensureLine(line.orderItemId)}
                  onLineQtyChange={(field, value) =>
                    setLineQty((prev) => ({
                      ...prev,
                      [line.orderItemId]: { ...(prev[line.orderItemId] ?? { good: "0", damaged: "0" }), [field]: value },
                    }))
                  }
                  onComponentQtyChange={(componentId, field, value) =>
                    setComponentQty((prev) => ({
                      ...prev,
                      [componentId]: { ...(prev[componentId] ?? { good: "0", damaged: "0" }), [field]: value },
                    }))
                  }
                  ensureComp={ensureComp}
                />
              ))}
            </ul>
            {tracked.map(([productId, units]) => {
              const shipped = candidate.batches.filter((b) => b.productId === productId);
              // Shipped before the product tracked expiry: the order knows no batch, so it is read off the pack.
              const unknown = shipped.length === 0;
              return (
              <div key={productId} className="space-y-2">
                <p className="text-sm">{tBatches.rich("rtoProduct", { sku: units.sku, code: (chunks) => <span className="font-mono tabular-nums">{chunks}</span> })}</p>
                <BatchFields
                  id={`rto-batch-${productId}`}
                  rows={rowsFor(productId, units)}
                  onChange={(rows) => setBatchRows((prev) => ({ ...prev, [productId]: rows }))}
                  allowNew={unknown}
                  options={shipped.map((b) => ({ ...b, quantity: plainQuantity(b.quantity) }))}
                  today={candidate.today}
                  buckets
                  warnExpired
                  target={formatUnits(units.available + units.damaged)}
                  hint={tBatches(unknown ? "rtoHintUnknown" : "rtoHint")}
                />
              </div>
              );
            })}
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="closeShort" className="size-4" />
              {t("rtoCloseShort")}
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="rto-reason">{t("rtoCloseReason")}</Label>
              <Textarea id="rto-reason" name="reason" className="min-h-11" />
            </div>
            <FieldError id="rto-batches-error" messages={fieldMessages(batchErrors)} />
            {validationError ? (
              <Alert variant="destructive" role="alert">
                {validationError}
              </Alert>
            ) : null}
            <Button type="submit" className="min-h-11 w-full" disabled={Boolean(validationError)}>
              {t("rtoReceive")}
            </Button>
          </fieldset>
        </form>
      )}
    </div>
  );
}

function fdGet(form: HTMLFormElement, name: string): string {
  return String(new FormData(form).get(name) ?? "");
}

function RtoLine({
  line,
  mode,
  onModeChange,
  lineQty,
  onLineQtyChange,
  onComponentQtyChange,
  ensureComp,
}: {
  line: RtoCandidateItemDto;
  mode: LineMode;
  onModeChange: (mode: LineMode) => void;
  lineQty: QtyRow;
  onLineQtyChange: (field: "good" | "damaged", value: string) => void;
  onComponentQtyChange: (componentId: string, field: "good" | "damaged", value: string) => void;
  ensureComp: (id: string) => QtyRow;
}) {
  const t = useTranslations("logistics");
  const isCombo = line.isBundle && line.components.length > 0;

  const quantityInputs = (
    itemId: string,
    sku: string,
    q: QtyRow,
    onChange: (field: "good" | "damaged", value: string) => void
  ) => (
    <>
      {quantityField(itemId, sku, "good", q.good, onChange, t("rtoGood"))}
      {quantityField(itemId, sku, "damaged", q.damaged, onChange, t("rtoDamaged"))}
    </>
  );

  return (
    <li className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono tabular-nums">{line.sku ?? "—"}</span>
        <span>{line.name}</span>
        {isCombo ? <ComboBadge /> : null}
      </div>
      {isCombo ? (
        <div role="group" aria-label={t("rtoGradeMode")} className="flex flex-wrap gap-2 text-xs">
          <Button
            type="button"
            size="sm"
            aria-pressed={mode === "component"}
            variant={mode === "component" ? "default" : "outline"}
            className="min-h-11"
            onClick={() => onModeChange("component")}
          >
            {t("rtoGradePerComponent")}
          </Button>
          <Button
            type="button"
            size="sm"
            aria-pressed={mode === "set"}
            variant={mode === "set" ? "default" : "outline"}
            className="min-h-11"
            onClick={() => onModeChange("set")}
          >
            {t("rtoGradeWholeSet")}
          </Button>
        </div>
      ) : null}
      {isCombo && mode === "component" ? (
        <ul className="space-y-2 rounded-md border bg-muted/30 p-2">
          {line.components.map((c) => {
            const q = ensureComp(c.componentId);
            return (
              <li key={c.componentId} className="grid gap-2 border-b border-border/60 pb-2 last:border-0 sm:grid-cols-6">
                <span className="sm:col-span-2">
                  <span className="text-xs text-muted-foreground">{t("rtoComponentLine")}</span>
                  <br />
                  <span className="font-mono tabular-nums">{c.sku}</span> · {c.name}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground sm:col-span-2">
                  {t("rtoQtyPerBundle")} {c.qtyPerBundle} · {t("rtoShipped")} {c.shipped} · {t("rtoRemaining")} {c.remaining}
                </span>
                {quantityInputs(c.componentId, c.sku, q, (field, value) => onComponentQtyChange(c.componentId, field, value))}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="grid gap-2 sm:grid-cols-5">
          <span className="tabular-nums text-muted-foreground sm:col-span-2">
            {t("rtoShipped")} {line.shipped} · {t("rtoRemaining")} {line.remaining}
          </span>
          {quantityInputs(line.orderItemId, line.sku ?? line.name, lineQty, onLineQtyChange)}
        </div>
      )}
    </li>
  );
}

function quantityField(
  itemId: string,
  sku: string,
  field: "good" | "damaged",
  value: string,
  onChange: (field: "good" | "damaged", value: string) => void,
  label: string
) {
  return (
    <div className="space-y-1">
      <Label htmlFor={`rto-${field}-${itemId}`}>{label}</Label>
      <Input
        id={`rto-${field}-${itemId}`}
        aria-label={`${label} ${sku}`}
        inputMode="decimal"
        className="min-h-11 tabular-nums"
        value={value}
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
        onChange={(e) => onChange(field, e.target.value)}
      />
    </div>
  );
}

function ScanForm({ inputRef }: { inputRef: React.RefObject<HTMLInputElement | null> }) {
  const t = useTranslations("logistics");
  const router = useRouter();
  return (
    <form
      className="space-y-1.5"
      action="/logistics/rto"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const awb = String(fd.get("awb") ?? "").trim();
        if (!awb) return;
        e.currentTarget.reset();
        inputRef.current?.focus();
        router.push(`/logistics/rto?awb=${encodeURIComponent(awb)}`);
      }}
    >
      <Label htmlFor="rto-awb">{t("rtoScan")}</Label>
      <Input ref={inputRef} id="rto-awb" name="awb" className="min-h-11 font-mono tabular-nums" autoFocus placeholder={t("rtoScanHint")} />
    </form>
  );
}