"use client";

import { Plus, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { stockCountCreateSchema } from "@/lib/inventory/schemas";
import { createStockCountSessionAction } from "@/app/(dashboard)/inventory/counts/actions";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { CountStatusBadge } from "@/components/inventory/count-status-badge";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime, formatNumber } from "@/lib/format";
import { STOCK_COUNT_STATUSES } from "@/lib/inventory/counts";
import type { StockCountListResult } from "@/lib/inventory/dto";

type Warehouse = { id: string; code: string; name: string; bins: { id: string; code: string }[] };

export function StockCountsWorkbench({
  list,
  status,
  warehouseId,
  warehouses,
  openNew,
  timeZone,
}: {
  list: StockCountListResult;
  status: string;
  warehouseId: string;
  warehouses: Warehouse[];
  openNew: boolean;
  timeZone: string;
}) {
  const t = useTranslations("stockCounts");
  const tCatalog = useTranslations("catalog");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const pageCount = Math.max(1, Math.ceil(list.total / list.pageSize));

  function push(patch: Record<string, string | undefined>) {
    const next = new URLSearchParams(searchParams.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    const qs = next.toString();
    router.push(qs ? `/inventory/counts?${qs}` : "/inventory/counts");
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1" })}>
          <Plus className="size-4" aria-hidden="true" />
          {t("new")}
        </Button>
      </header>

      <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:max-w-xl">
        <div className="space-y-1.5">
          <Label htmlFor="cnt-status">{t("statusLabel")}</Label>
          <NativeSelect id="cnt-status" className="min-h-11" value={status} onChange={(e) => push({ status: e.target.value, page: undefined })}>
            <option value="">{tCatalog("filterAny")}</option>
            {STOCK_COUNT_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cnt-wh">{t("warehouse")}</Label>
          <NativeSelect id="cnt-wh" className="min-h-11" value={warehouseId} onChange={(e) => push({ warehouseId: e.target.value, page: undefined })}>
            <option value="">{tCatalog("filterAny")}</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
          </NativeSelect>
        </div>
      </div>

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("number")}</TableHead>
              <TableHead>{t("statusLabel")}</TableHead>
              <TableHead>{t("location")}</TableHead>
              <TableHead className="text-right">{t("progress")}</TableHead>
              <TableHead className="text-right">{t("differences")}</TableHead>
              <TableHead>{t("started")}</TableHead>
              <TableHead>{t("lastStep")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.rows.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="text-muted-foreground">{t("empty")}</TableCell></TableRow>
            ) : (
              list.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link href={`/inventory/counts/${r.id}`} className="inline-flex min-h-11 items-center whitespace-nowrap font-mono tabular-nums underline-offset-2 hover:underline">{r.countNumber}</Link>
                  </TableCell>
                  <TableCell><CountStatusBadge status={r.status} /></TableCell>
                  <TableCell className="whitespace-nowrap font-mono tabular-nums">{r.warehouseCode}{r.binCode ? ` · ${r.binCode}` : ""}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(r.countedCount, locale)} / {formatNumber(r.lineCount, locale)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(r.varianceCount, locale)}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">
                    {formatDateTime(r.createdAt, locale, timeZone)}
                    {r.createdByName ? <span className="block text-muted-foreground">{r.createdByName}</span> : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">
                    {r.postedAt ? t("postedAt", { at: formatDateTime(r.postedAt, locale, timeZone) }) : r.submittedAt ? t("submittedAt", { at: formatDateTime(r.submittedAt, locale, timeZone) }) : "—"}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm tabular-nums text-muted-foreground">{tCatalog("pageOf", { page: list.page, total: pageCount })}</span>
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={list.page <= 1} onClick={() => push({ page: String(list.page - 1) })}>{tCatalog("prevPage")}</Button>
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={list.page >= pageCount} onClick={() => push({ page: String(list.page + 1) })}>{tCatalog("nextPage")}</Button>
        </div>
      </div>

      {openNew ? <NewCountSheet warehouses={warehouses} onClose={() => push({ new: undefined })} /> : null}
    </div>
  );
}

function NewCountSheet({ warehouses, onClose }: { warehouses: Warehouse[]; onClose: () => void }) {
  const t = useTranslations("stockCounts");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("errors");
  const router = useRouter();
  const fieldMessages = useFieldMessages();
  const key = useRef(newIdempotencyKey());
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "stock-count-new", labels: { productIds: t("onlyProducts") } });
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? "");
  const [products, setProducts] = useState<{ id: string; sku: string; name: string }[]>([]);
  const bins = warehouses.find((w) => w.id === warehouseId)?.bins ?? [];

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setError(null);
    const input = {
      warehouseId,
      binId: String(fd.get("binId") ?? "") || null,
      productIds: products.map((p) => p.id),
      notes: String(fd.get("notes") ?? "") || null,
      idempotencyKey: key.current,
    };
    if (!fields.validate(stockCountCreateSchema, input)) return;
    startTransition(async () => {
      const result = await createStockCountSessionAction(input).catch((err: unknown) => {
        console.error("[stock-counts] create failed", err);
        return null; // The count may exist: the same key makes trying again safe.
      });
      if (!result) return setError(tErrors("noReply"));
      if (!result.ok) {
        // `nothing_to_count` and `too_many_lines` arrive as the name of the field error.
        const whole = fieldMessages(Object.keys(result.fieldErrors ?? {}).filter((k) => k === "nothing_to_count" || k === "too_many_lines"));
        return setError(whole ? fields.say(whole.join(" ")) : fields.report(result));
      }
      router.push(`/inventory/counts/${result.data.sessionId}`);
    });
  }

  return (
    <Sheet open onOpenChange={(next) => !next && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("new")}</SheetTitle>
          <SheetDescription>{t("newHint")} {t("whatToCount")}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
        <ErrorForm form={fields} onSubmit={onSubmit} className="mt-4" noValidate>
          <fieldset disabled={pending} className="min-w-0 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="cnt-new-wh">{t("warehouse")}</Label>
              <NativeSelect id="cnt-new-wh" data-field="warehouseId" className="min-h-11" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cnt-new-bin">{t("bin")}</Label>
              <NativeSelect key={warehouseId} id="cnt-new-bin" name="binId" className="min-h-11" defaultValue="" disabled={bins.length === 0}>
                <option value="">{t("allBins")}</option>
                {bins.map((b) => <option key={b.id} value={b.id}>{b.code}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-2">
              <SkuCombobox label={t("onlyProducts")} purpose="stock" warehouseId={warehouseId} excludeBundles excludeProductIds={products.map((p) => p.id)} onPick={(hit) => setProducts((prev) => [...prev, { id: hit.id, sku: hit.sku, name: hit.name }])} />
              <p className="text-xs text-muted-foreground">{t("onlyProductsHint")}</p>
              {products.length > 0 ? (
                <ul className="divide-y rounded-md border text-sm">
                  {products.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-1">
                      <span className="min-w-0"><span className="font-mono tabular-nums">{p.sku}</span> <span className="text-xs text-muted-foreground">{p.name}</span></span>
                      <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 cursor-pointer" aria-label={t("removeProduct", { sku: p.sku })} onClick={() => setProducts((prev) => prev.filter((x) => x.id !== p.id))}>
                        <X className="size-4" aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <FormFieldError form={fields} name="productIds" />
            <div className="space-y-1.5">
              <Label htmlFor="cnt-new-notes">{t("notes")}</Label>
              <Textarea id="cnt-new-notes" name="notes" rows={2} maxLength={1000} />
            </div>
            <Button type="submit" className="min-h-11 w-full cursor-pointer">{pending ? tCommon("saving") : t("start")}</Button>
          </fieldset>
        </ErrorForm>
      </SheetContent>
    </Sheet>
  );
}
