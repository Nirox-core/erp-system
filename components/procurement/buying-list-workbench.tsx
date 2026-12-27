"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { buyingListDraftSchema } from "@/lib/inventory/schemas";
import { createDraftPoFromBuyingListAction } from "@/app/(dashboard)/procurement/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { formatMoney, formatNumber } from "@/lib/format";
import { plainQuantity, unitsOrNull } from "@/lib/inventory/batch-rows";
import type { BuyingList, BuyingListGroup, BuyingListLine } from "@/lib/inventory/buying-list";
import type { BuyingListDraftResult } from "@/lib/inventory/dto";

type Option = { id: string; name: string };
const MAX_LINES = 200;

export function BuyingListWorkbench({
  list,
  warehouses,
  warehouseId,
  canDraft,
  suppliers,
  moreSuppliers,
}: {
  list: BuyingList;
  warehouses: { id: string; code: string; name: string }[];
  warehouseId: string;
  /** procurement.manage: warehouse staff see what to buy, never prices or the draft button. */
  canDraft: boolean;
  suppliers: Option[];
  moreSuppliers: boolean;
}) {
  const t = useTranslations("buyingList");
  const tCatalog = useTranslations("catalog");
  const router = useRouter();
  // Kept here: a drafted group leaves the list, and its link has to stay.
  const [drafts, setDrafts] = useState<BuyingListDraftResult[]>([]);
  const draftsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The drafted group may have been far down, and is gone now: bring its link into view.
    if (drafts.length > 0) draftsRef.current?.scrollIntoView({ block: "center" });
  }, [drafts]);
  const sections = [
    { key: "buyWhenOrdered", groups: list.buyWhenOrdered },
    { key: "keepInStock", groups: list.keepInStock },
  ] as const;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t(canDraft ? "subtitle" : "subtitleReadOnly")}</p>
        </div>
        <div className="w-full space-y-1.5 sm:w-64">
          <Label htmlFor="bl-wh">{tCatalog("filterWarehouse")}</Label>
          <NativeSelect
            id="bl-wh"
            className="min-h-11"
            value={warehouseId}
            onChange={(e) => router.push(e.target.value ? `/procurement/buying-list?warehouseId=${e.target.value}` : "/procurement/buying-list")}
          >
            <option value="">{tCatalog("filterAny")}</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
            ))}
          </NativeSelect>
        </div>
      </header>

      <div ref={draftsRef} className="space-y-3 empty:hidden">
      {drafts.map((d) => (
        <Alert key={d.purchaseOrderId} variant="success" className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 space-y-1">
            <span className="block tabular-nums">{t("drafted", { number: d.poNumber })}</span>
            {d.unpricedSkus.length > 0 ? <span className="block text-xs tabular-nums text-amber-800 dark:text-amber-300">{t("unpriced", { skus: d.unpricedSkus.join(", ") })}</span> : null}
          </span>
          <Link href={`/procurement?poId=${d.purchaseOrderId}`} className="inline-flex min-h-11 items-center font-medium underline underline-offset-2">
            {t("openDraft", { number: d.poNumber })}
          </Link>
        </Alert>
      ))}
      </div>
      {list.truncated ? <Alert className="border-amber-600/40 text-amber-800 dark:text-amber-300">{t("truncated")}</Alert> : null}

      {sections.map(({ key, groups }) => (
        <section key={key} aria-labelledby={`bl-${key}`} className="space-y-3">
          <div className="space-y-1">
            <h2 id={`bl-${key}`} className="text-base font-semibold">{t(`${key}.title`)}</h2>
            <p className="text-sm text-muted-foreground">{t(`${key}.hint`)}</p>
          </div>
          {groups.length === 0 ? (
            <p className="rounded-md border p-4 text-sm text-muted-foreground">{t(`${key}.empty`)}</p>
          ) : (
            groups.map((group) => (
              <SupplierGroup
                key={group.supplierId ?? "unassigned"}
                group={group}
                canDraft={canDraft}
                suppliers={suppliers}
                moreSuppliers={moreSuppliers}
                onDrafted={(d) => setDrafts((prev) => [d, ...prev.filter((p) => p.purchaseOrderId !== d.purchaseOrderId)])}
              />
            ))
          )}
        </section>
      ))}
    </div>
  );
}

function SupplierGroup({
  group,
  ...rest
}: {
  group: BuyingListGroup;
  canDraft: boolean;
  suppliers: Option[];
  moreSuppliers: boolean;
  onDrafted: (draft: BuyingListDraftResult) => void;
}) {
  const t = useTranslations("buyingList");
  const locale = useLocale();
  const headingId = useId();
  // A purchase order delivers to one location, so each location of the group becomes its own draft.
  const byWarehouse = new Map<string, BuyingListLine[]>();
  for (const line of group.lines) byWarehouse.set(line.warehouseId, [...(byWarehouse.get(line.warehouseId) ?? []), line]);

  return (
    <article aria-labelledby={headingId} className="rounded-md border">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-4 py-3">
        <h3 id={headingId} className="text-sm font-medium">{group.supplierId === null ? t("unassigned") : group.supplierName}</h3>
        <p className="text-xs tabular-nums text-muted-foreground">
          {t("lineCount", { count: group.lines.length })}
          {group.cost?.currency ? ` · ${t("estimate", { total: formatMoney(group.cost.estimatedTotal, group.cost.currency, locale) })}` : ""}
          {group.cost && group.cost.unpricedLines > 0 ? ` · ${t("unpricedLines", { count: group.cost.unpricedLines })}` : ""}
        </p>
      </header>
      <div className="divide-y">
        {[...byWarehouse].map(([warehouseId, lines]) => (
          // Keyed by content: after a refresh the quantities start again from the new suggestions.
          <DraftForm key={`${warehouseId}:${lines.map((l) => `${l.productId}=${l.suggestedQty}`).join()}`} group={group} warehouseId={warehouseId} lines={lines} {...rest} />
        ))}
      </div>
    </article>
  );
}

function DraftForm({
  group,
  warehouseId,
  lines,
  canDraft,
  suppliers,
  moreSuppliers,
  onDrafted,
}: {
  group: BuyingListGroup;
  warehouseId: string;
  lines: BuyingListLine[];
  canDraft: boolean;
  suppliers: Option[];
  moreSuppliers: boolean;
  onDrafted: (draft: BuyingListDraftResult) => void;
}) {
  const t = useTranslations("buyingList");
  const tErrors = useTranslations("errors");
  const locale = useLocale();
  const router = useRouter();
  const id = useId();
  const key = useRef(newIdempotencyKey());
  const [pending, startTransition] = useTransition();
  const [qty, setQty] = useState<Record<string, string>>({});
  const [supplierId, setSupplierId] = useState(group.supplierId ?? "");
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: `buying-list-${id}`, labels: { lines: t("linesLabel") } });
  const [changed, setChanged] = useState(false);
  const quantityOf = (line: BuyingListLine) => qty[line.productId] ?? plainQuantity(line.suggestedQty);
  /** An empty or zero quantity leaves the line on the list for later. */
  const isWanted = (line: BuyingListLine) => quantityOf(line).trim() !== "" && unitsOrNull(quantityOf(line)) !== BigInt(0);
  useClearOnRowChange(fields.clear, "lines", lines.filter(isWanted).map((l) => l.productId).join(" "));
  const code = lines[0]!.warehouseCode;

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const wanted = lines.filter(isWanted).map((l) => ({ productId: l.productId, quantity: quantityOf(l).trim(), suggestedQty: plainQuantity(l.suggestedQty) }));
    setChanged(false);
    if (wanted.length === 0) return setError(fields.say(t("needQuantity")));
    if (wanted.length > MAX_LINES) return setError(fields.say(t("tooMany", { max: MAX_LINES })));
    setError(null);
    const input = { supplierId, warehouseId, notes: null, lines: wanted, idempotencyKey: key.current };
    if (!fields.validate(buyingListDraftSchema, input)) return;
    startTransition(async () => {
      const result = await createDraftPoFromBuyingListAction(input).catch((err: unknown) => {
        console.error("[buying-list] draft failed", err);
        return null; // The draft may exist: the same key makes trying again safe.
      });
      if (!result) return setError(tErrors("noReply"));
      if (!result.ok) {
        setError(fields.report(result));
        setChanged(result.error === "stale");
        return;
      }
      key.current = newIdempotencyKey();
      onDrafted(result.data);
      router.refresh();
    });
  }

  return (
    <ErrorForm form={fields} onSubmit={onSubmit} aria-label={t("formLabel", { warehouse: code })} noValidate>
      <fieldset disabled={pending} className="min-w-0">
        <p className="px-4 pt-3 text-xs text-muted-foreground">{t("deliverTo")} <span className="font-mono tabular-nums text-foreground">{code}</span></p>
        <ul className="divide-y">
          {lines.map((line, index) => (
            <li key={line.productId} className="grid gap-3 px-4 py-3 text-sm lg:grid-cols-[minmax(0,1.3fr)_minmax(0,2fr)_10rem] lg:items-center">
              <div className="min-w-0 space-y-1">
                <p className="font-mono tabular-nums">{line.sku}</p>
                <p className="text-xs text-muted-foreground">{line.name}</p>
                <span className="flex flex-wrap gap-1">
                  {line.trackExpiry ? <StatusBadge tone="info">{t("expiryTracked")}</StatusBadge> : null}
                  {line.supplierSku ? <span className="font-mono text-xs tabular-nums text-muted-foreground">{t("supplierSku", { sku: line.supplierSku })}</span> : null}
                </span>
              </div>
              <Figures line={line} />
              {canDraft ? (
                <div className="space-y-1">
                  <Label htmlFor={`${id}-${line.productId}`} className="text-xs">{t("orderQty", { uom: line.uom })}</Label>
                  <Input
                    id={`${id}-${line.productId}`}
                    data-field={isWanted(line) ? `lines.${lines.slice(0, index).filter(isWanted).length}.quantity` : undefined}
                    aria-label={t("orderQtyFor", { sku: line.sku })}
                    inputMode="decimal"
                    autoComplete="off"
                    className="min-h-11 text-right tabular-nums"
                    value={quantityOf(line)}
                    onChange={(e) => setQty((prev) => ({ ...prev, [line.productId]: e.target.value }))}
                  />
                  {line.cost ? (
                    <p className="text-right text-xs tabular-nums text-muted-foreground">
                      {line.cost.supplierPrice !== null ? t("unitPrice", { price: formatMoney(line.cost.supplierPrice, group.cost?.currency, locale) }) : t("noPrice")}
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="flex justify-between gap-2 lg:block lg:text-right">
                  <span className="text-xs text-muted-foreground">{t("suggested")}</span>{" "}
                  <span className="font-medium tabular-nums">{formatNumber(line.suggestedQty, locale)} {line.uom}</span>
                </p>
              )}
            </li>
          ))}
        </ul>
        {canDraft ? (
          <div className="space-y-3 border-t px-4 py-3">
            {error ? (
              <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
                <span>{error}</span>
                {changed ? (
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => { setError(null); setChanged(false); setQty({}); router.refresh(); }}>
                    {t("refreshList")}
                  </Button>
                ) : null}
              </Alert>
            ) : null}
            <FormFieldError form={fields} name="lines" />
            <div className="flex flex-wrap items-end justify-end gap-3">
              {group.supplierId === null ? (
                <div className="w-full space-y-1.5 sm:w-64">
                  <Label htmlFor={`${id}-supplier`}>{t("pickSupplier")}</Label>
                  <NativeSelect id={`${id}-supplier`} data-field="supplierId" className="min-h-11" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                    <option value="">{t("pickSupplierPlaceholder")}</option>
                    {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </NativeSelect>
                  {moreSuppliers ? <p className="text-xs text-muted-foreground">{t("moreSuppliers")}</p> : null}
                </div>
              ) : null}
              <Button type="submit" className="min-h-11 w-full cursor-pointer sm:w-auto">{pending ? t("drafting") : t("createDraft")}</Button>
            </div>
          </div>
        ) : null}
      </fieldset>
    </ErrorForm>
  );
}

/** Why the line is on the list: units only. */
function Figures({ line }: { line: BuyingListLine }) {
  const t = useTranslations("buyingList");
  const locale = useLocale();
  const some = (v: string | null) => v !== null && Number(v) > 0;
  const figures: [string, string][] = [
    ...(line.mode === "buy_when_ordered"
      ? ([
          [t("ordered", { count: line.orderCount }), line.demandQty],
          ...(some(line.comboDemandQty) ? [[t("inCombos"), line.comboDemandQty]] : []),
          [t("reserved"), line.reservedQty],
        ] as [string, string][])
      : ([[t("reorderPoint"), line.reorderPoint]] as [string, string][])),
    [t("available"), line.availableQty],
    ...(some(line.expiredQty) ? ([[t("expired"), line.expiredQty]] as [string, string][]) : []),
    [t("onOrder"), line.onOrderQty],
    ...(some(line.draftQty) ? ([[t("inDrafts"), line.draftQty]] as [string, string][]) : []),
  ];
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-3 xl:grid-cols-5">
      {figures.map(([label, value]) => (
        <div key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="font-medium tabular-nums">{formatNumber(value, locale)}</dd>
        </div>
      ))}
    </dl>
  );
}
