"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { Download, FileUp, PackagePlus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";

import { deleteProductAction, setProductTaxCodesAction } from "@/app/(dashboard)/catalog/actions";
import { setStoreListedAction } from "@/app/(dashboard)/integrations/store-actions";
import { useStoreLabel } from "@/components/integrations/store-label";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { ExtraCostLine } from "@/lib/catalog/cost-math";
import type { ProductDTO, ProductListResult } from "@/lib/catalog/dto";
import type { CatalogFacets } from "@/lib/catalog/queries";
import { ITEM_KINDS, type ProductListFilters } from "@/lib/catalog/schemas";
import { countsStock } from "@/lib/catalog/stock-counted";
import { formatMoney, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StoreOption } from "@/lib/marketplace/store-dto";
import { normalizeTaxCode } from "@/lib/tax/engine";
import { taxCodeState } from "@/lib/tax/rates";

import { ItemTypeBadge } from "@/components/catalog/item-type-badge";
import { StockingBadges } from "@/components/inventory/batch-badges";

import { CatalogImportDrawer } from "./catalog-import-drawer";
import { ProductDrawer } from "./product-drawer";

export type CatalogSection = "items" | "products";

/** Filters that mean the same in both sections, so changing section keeps them. */
const SHARED_FILTERS = ["q", "category", "brand", "tax", "store", "listing", "stockAttention", "lowStockOnly", "sort", "dir", "pageSize"];

export function CatalogWorkbench({
  list,
  section,
  sectionTotals,
  defaultExtraCosts,
  facets,
  filters,
  stores,
  canManageListings,
  canManage,
  canAdjust,
  canViewLedger,
  canExport,
  canViewCost,
  detail,
  openProductId,
  openNew,
  justCreated,
  historySlot,
  channelsSlot,
  variantOf,
}: {
  list: ProductListResult;
  section: CatalogSection;
  /** Matches of the current filters in each section, so a search never looks empty when the match is next door. */
  sectionTotals: Record<CatalogSection, number>;
  defaultExtraCosts: ExtraCostLine[] | null | undefined;
  facets: CatalogFacets;
  filters: ProductListFilters;
  stores: StoreOption[];
  canManageListings: boolean;
  canManage: boolean;
  canAdjust: boolean;
  canViewLedger: boolean;
  canExport: boolean;
  canViewCost: boolean;
  detail: Awaited<ReturnType<typeof import("@/lib/catalog/queries").getProductDetail>> | null;
  openProductId: string | null;
  openNew: boolean;
  justCreated: "saved" | "images_pending" | null;
  historySlot: React.ReactNode;
  channelsSlot: React.ReactNode | null;
  variantOf?: string | null;
}) {
  const t = useTranslations("catalog");
  const tCommon = useTranslations("common");
  const tErrors = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  /** "" = nothing chosen, "none" = remove the code, "code:X" = that code. */
  const [bulkTax, setBulkTax] = useState("");
  const tStores = useTranslations("stores");
  const tBatches = useTranslations("batches");
  const storeLabel = useStoreLabel();
  const [bulkStore, setBulkStore] = useState("");
  const [bulkVariants, setBulkVariants] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const currency = list.meta.currency;
  const { tax } = facets;
  const taxCodes = tax?.usesCodes ? tax.codes : [];
  // A code in the URL that is not in the list any more still shows as the active filter.
  const taxFilter = filters.tax ?? "";
  const taxFilterOption =
    taxCodes.map((c) => `code:${c.code}`).find((v) => normalizeTaxCode(v) === normalizeTaxCode(taxFilter)) ?? taxFilter;

  const pushFilters = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      // Opened from a link without one: closing or filtering must not change the section on screen.
      next.set("section", section);
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === "") next.delete(k);
        else next.set(k, v);
      }
      router.push(`/catalog?${next.toString()}`);
    },
    [router, searchParams, section]
  );

  function sectionHref(target: CatalogSection): string {
    const next = new URLSearchParams({ section: target });
    for (const key of SHARED_FILTERS) {
      const value = searchParams.get(key);
      if (value) next.set(key, value);
    }
    return `/catalog?${next.toString()}`;
  }

  // Back, Forward and the section links change the URL while the form stays: show the filters that are in use.
  const filterForm = useRef<HTMLFormElement>(null);
  const filterKey = JSON.stringify({ ...filters, page: 0, tax: taxFilterOption });
  const shownKey = useRef(filterKey);
  useEffect(() => {
    // Not on the first load: a filter picked before the page finished loading would be wiped.
    if (shownKey.current === filterKey) return;
    shownKey.current = filterKey;
    const shown = JSON.parse(filterKey) as Record<string, string | number | boolean | undefined>;
    for (const el of filterForm.current?.elements ?? []) {
      if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = shown[el.name] === true;
      else if ((el instanceof HTMLInputElement || el instanceof HTMLSelectElement) && el.name) el.value = String(shown[el.name] ?? "");
    }
  }, [filterKey]);

  const columns = useMemo<ColumnDef<ProductDTO>[]>(() => {
    const cols: ColumnDef<ProductDTO>[] = [
      {
        id: "select",
        header: ({ table }) => (
          <input
            type="checkbox"
            className="size-4 cursor-pointer"
            checked={table.getIsAllPageRowsSelected()}
            onChange={table.getToggleAllPageRowsSelectedHandler()}
            aria-label={t("selectAllOnPage")}
          />
        ),
        cell: ({ row }) => (
          <input
            type="checkbox"
            className="size-4 cursor-pointer"
            checked={row.getIsSelected()}
            onChange={row.getToggleSelectedHandler()}
            aria-label={t("selectRow", { sku: row.original.sku })}
          />
        ),
        enableSorting: false,
        enableHiding: false,
      },
      {
        accessorKey: "sku",
        header: t("colSku"),
        cell: ({ row }) => (
          <button
            type="button"
            className="min-h-11 cursor-pointer text-left font-mono text-sm tabular-nums underline-offset-2 hover:underline"
            onClick={() => pushFilters({ productId: row.original.id, new: undefined, tab: undefined })}
          >
            {row.original.sku}
          </button>
        ),
      },
      { accessorKey: "name", header: t("colName"), cell: ({ row }) => <span className="line-clamp-2">{row.original.name}</span> },
      {
        id: "kind",
        header: t("colKind"),
        cell: ({ row }) => {
          const p = row.original;
          return (
            <span className="flex flex-col items-start gap-1">
              <ItemTypeBadge itemKind={p.itemKind} isBundle={p.isBundle} />
              {p.variantOf ? <StatusBadge tone="neutral">{t("kindVariant")}</StatusBadge> : null}
              {p.isBundle || p.itemKind === "service" ? null : <StockingBadges product={p} />}
            </span>
          );
        },
      },
      {
        id: "available",
        header: t("colAvailable"),
        cell: ({ row }) => !countsStock(row.original) ? (
          <span className="text-xs text-muted-foreground">{t("notCounted")}</span>
        ) : (
          <span className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums">{formatNumber(row.original.stock.available, locale)}</span>
            {row.original.isBundle ? (
              <span className="text-xs text-muted-foreground" title={t("virtualAvailability")}>
                {t("virtualAvailabilityShort")}
              </span>
            ) : null}
            {Number(row.original.stock.expired) > 0 ? (
              <StatusBadge tone="danger" className="tabular-nums">
                {tBatches("expiredCount", { quantity: formatNumber(row.original.stock.expired, locale) })}
              </StatusBadge>
            ) : null}
          </span>
        ),
      },
      {
        id: "alerts",
        header: t("colAlerts"),
        cell: ({ row }) =>
          row.original.openAlerts > 0 ? (
            <Badge variant="destructive" className="tabular-nums">
              {row.original.openAlerts}
            </Badge>
          ) : (
            <span className="text-muted-foreground">{tCommon("notAvailable")}</span>
          ),
      },
      {
        accessorKey: "sellingPrice",
        header: t("colSell"),
        cell: ({ row }) => (
          <span className="tabular-nums">{row.original.isSellable ? formatMoney(row.original.sellingPrice, currency, locale) : tCommon("notAvailable")}</span>
        ),
      },
      {
        id: "tax",
        header: t("colTax"),
        cell: ({ row }) => {
          const state = taxCodeState(row.original.taxCode, tax);
          if (state.kind === "none") {
            return (
              <span className="whitespace-nowrap text-muted-foreground tabular-nums">
                {tax?.defaultRate ? t("taxDefaultCell", { rate: tax.defaultRate }) : tCommon("notAvailable")}
              </span>
            );
          }
          return (
            <span className="flex flex-wrap items-center gap-1.5 tabular-nums">
              <span className="whitespace-nowrap">
                {state.kind === "known" ? t("taxCodeOption", { code: state.code, rate: state.rate }) : state.code}
              </span>
              {state.kind === "unknown" ? <StatusBadge tone="warning">{t("taxNoRate")}</StatusBadge> : null}
            </span>
          );
        },
      },
    ];
    if (canViewCost) {
      cols.push(
        {
          id: "cost",
          header: t("colCost"),
          cell: ({ row }) =>
            row.original.costVisible ? (
              <span className="tabular-nums">{formatMoney(row.original.costPrice, currency, locale)}</span>
            ) : (
              tCommon("notAvailable")
            ),
        },
        {
          id: "margin",
          header: t("colMargin"),
          cell: ({ row }) =>
            row.original.costVisible && row.original.isSellable && row.original.marginPct ? (
              <span className="tabular-nums">{row.original.marginPct}%</span>
            ) : (
              tCommon("notAvailable")
            ),
        }
      );
    }
    cols.push({
      accessorKey: "barcode",
      header: t("colBarcode"),
      cell: ({ row }) => (
        <span className="font-mono text-xs tabular-nums">{row.original.barcode ?? tCommon("notAvailable")}</span>
      ),
    });
    return cols;
  }, [canViewCost, currency, locale, pushFilters, t, tax, tBatches, tCommon]);

  const table = useReactTable({
    data: list.rows,
    columns,
    state: { rowSelection, columnVisibility },
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
    enableRowSelection: true,
  });

  const selectedRows = table.getSelectedRowModel().rows.map((r) => r.original);
  const selectedIds = selectedRows.map((r) => r.id);
  const exportQs = (() => {
    const next = new URLSearchParams(searchParams.toString());
    next.set("section", section);
    // A filter the page left out (an old link) must not narrow the file either.
    if (!filters.itemKind) next.delete("itemKind");
    if (filters.kind === "all") next.delete("kind");
    return next.toString();
  })();
  const totalPages = Math.max(1, Math.ceil(list.total / list.pageSize));

  function onBulkDelete() {
    if (!canManage || selectedIds.length === 0) return;
    if (!window.confirm(t("bulkDeleteConfirm", { count: selectedIds.length }))) return;
    setActionError(null);
    setActionNotice(null);
    startTransition(async () => {
      try {
        for (const row of selectedRows) {
          // The row's updated_at guards against deleting a product someone just edited.
          const res = await deleteProductAction({ productId: row.id, expectedUpdatedAt: row.updatedAt });
          if (!res.ok) {
            setActionError(tErrors(res));
            return;
          }
        }
      } finally {
        // Earlier deletes may already have committed: always re-read the list and clear selection.
        setRowSelection({});
        router.refresh();
      }
    });
  }

  function onBulkTax() {
    if (!canManage || !bulkTax || selectedRows.length === 0) return;
    setActionError(null);
    setActionNotice(null);
    startTransition(async () => {
      const res = await setProductTaxCodesAction({
        taxCode: bulkTax === "none" ? null : bulkTax.slice("code:".length),
        products: selectedRows.map((r) => ({ productId: r.id, expectedUpdatedAt: r.updatedAt })),
      });
      if (!res.ok) setActionError(res.fieldErrors?.taxCode ? t("taxCodeRejected") : tErrors(res));
      else {
        setActionNotice(t("bulkTaxDone", { count: res.data.updated }));
        setRowSelection({});
        setBulkTax("");
      }
      // Also after a refusal: it means the list or the codes on screen are out of date.
      router.refresh();
    });
  }

  function onBulkListed(listed: boolean) {
    if (!canManageListings || !bulkStore || selectedIds.length === 0) return;
    setActionError(null);
    setActionNotice(null);
    startTransition(async () => {
      const res = await setStoreListedAction({ store: bulkStore, listed, productIds: selectedIds, includeVariants: bulkVariants });
      if (!res.ok) setActionError(tErrors(res));
      else {
        setActionNotice(tStores("bulkDone", { count: res.data.changed }));
        setRowSelection({});
        setBulkVariants(false);
      }
      router.refresh();
    });
  }

  const drawerOpen = openNew || Boolean(openProductId);

  function closeDrawer() {
    pushFilters({ productId: undefined, tab: undefined, new: undefined, variantOf: undefined, created: undefined });
  }

  /** Opens the new product in edit mode, where stock can be added. */
  function openCreated(productId: string, outcome: "saved" | "images_pending") {
    pushFilters({ new: undefined, variantOf: undefined, productId, created: outcome });
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("catalogTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("catalogSubtitle")}</p>
        </div>
        {canManage ? (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 cursor-pointer"
              onClick={() => setImportOpen(true)}
            >
              <FileUp className="size-4" aria-hidden="true" />
              {t("importCsv")}
            </Button>
            <Button
              type="button"
              className="min-h-11 cursor-pointer"
              onClick={() => pushFilters({ new: "1", productId: undefined, tab: undefined, variantOf: undefined, created: undefined })}
            >
              <PackagePlus className="size-4" aria-hidden="true" />
              {t(section === "products" ? "newProduct" : "newItem")}
            </Button>
          </div>
        ) : null}
      </header>

      <nav aria-label={t("sectionsLabel")} className="space-y-2">
        <div className="flex gap-1 border-b">
          {(["items", "products"] as const).map((id) => (
            <Link
              key={id}
              href={sectionHref(id)}
              prefetch={false}
              aria-current={section === id ? "page" : undefined}
              className={cn(
                "-mb-px inline-flex min-h-11 items-center gap-2 border-b-2 px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                section === id ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`section.${id}`)}
              <span className="rounded-full bg-muted px-2 text-xs tabular-nums text-muted-foreground">{formatNumber(sectionTotals[id], locale)}</span>
            </Link>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">{t(`sectionHint.${section}`)}</p>
      </nav>

      <form
        ref={filterForm}
        className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          pushFilters({
            q: String(fd.get("q") ?? ""),
            category: String(fd.get("category") ?? ""),
            brand: String(fd.get("brand") ?? ""),
            kind: section === "items" ? String(fd.get("kind") ?? "all") : undefined,
            itemKind: section === "items" ? String(fd.get("itemKind") ?? "") : undefined,
            tax: String(fd.get("tax") ?? ""),
            store: String(fd.get("store") ?? ""),
            listing: String(fd.get("listing") ?? ""),
            stockAttention: fd.get("stockAttention") === "on" ? "true" : undefined,
            lowStockOnly: fd.get("lowStockOnly") === "on" ? "true" : undefined,
            sort: String(fd.get("sort") ?? "sku"),
            dir: String(fd.get("dir") ?? "asc"),
            page: "1",
            pageSize: String(fd.get("pageSize") ?? String(filters.pageSize)),
          });
        }}
      >
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="cat-q">{t("filterSearch")}</Label>
          <Input
            id="cat-q"
            name="q"
            defaultValue={filters.q ?? ""}
            placeholder={t("filterSearchHint")}
            className="min-h-11 font-mono tabular-nums"
            autoComplete="off"
          />
        </div>
        {section === "items" ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="cat-item-kind">{t("fieldItemKind")}</Label>
              <NativeSelect id="cat-item-kind" name="itemKind" defaultValue={filters.itemKind ?? ""} className="min-h-11">
                <option value="">{t("kindAll")}</option>
                {ITEM_KINDS.map((k) => (
                  <option key={k} value={k}>{t(`itemType.${k}`)}</option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cat-kind">{t("filterVariants")}</Label>
              <NativeSelect id="cat-kind" name="kind" defaultValue={filters.kind} className="min-h-11">
                <option value="all">{t("filterAny")}</option>
                <option value="simple">{t("kindSimple")}</option>
                <option value="parent">{t("kindParent")}</option>
                <option value="variant">{t("kindVariant")}</option>
              </NativeSelect>
            </div>
          </>
        ) : null}
        <div className="space-y-1.5">
          <Label htmlFor="cat-sort">{t("filterSort")}</Label>
          <NativeSelect id="cat-sort" name="sort" defaultValue={filters.sort} className="min-h-11">
            <option value="sku">{t("colSku")}</option>
            <option value="name">{t("colName")}</option>
            <option value="updatedAt">{t("sortUpdated")}</option>
            <option value="available">{t("colAvailable")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-category">{t("filterCategory")}</Label>
          <NativeSelect id="cat-category" name="category" defaultValue={filters.category ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {facets.categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-brand">{t("filterBrand")}</Label>
          <NativeSelect id="cat-brand" name="brand" defaultValue={filters.brand ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {facets.brands.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-tax">{t("filterTax")}</Label>
          {/* Keyed: the banner link changes this filter while the page stays open. */}
          <NativeSelect key={taxFilterOption} id="cat-tax" name="tax" defaultValue={taxFilterOption} className="min-h-11 tabular-nums">
            <option value="">{t("filterAny")}</option>
            <option value="none">{t("taxFilterNone")}</option>
            <option value="unknown">{t("taxFilterUnknown")}</option>
            {taxCodes.map((c) => (
              <option key={c.code} value={`code:${c.code}`}>
                {t("taxCodeOption", { code: c.code, rate: c.rate })}
              </option>
            ))}
            {taxFilterOption.startsWith("code:") && !taxCodes.some((c) => `code:${c.code}` === taxFilterOption) ? (
              <option value={taxFilterOption}>{taxFilterOption.slice("code:".length)}</option>
            ) : null}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-store">{tStores("filterStore")}</Label>
          <NativeSelect key={`store:${filters.store ?? ""}`} id="cat-store" name="store" defaultValue={filters.store ?? ""} className="min-h-11">
            <option value="">{tStores("anyStore")}</option>
            {stores.map((s) => (
              <option key={s.ref} value={s.ref}>{storeLabel(s)}</option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-listing">{tStores("filterListing")}</Label>
          <NativeSelect key={`listing:${filters.listing ?? ""}`} id="cat-listing" name="listing" defaultValue={filters.listing ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            <option value="listed">{tStores("filterListed")}</option>
            <option value="unlisted">{tStores("filterUnlisted")}</option>
            <option value="nowhere">{tStores("filterNowhere")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-dir">{t("filterDirection")}</Label>
          <NativeSelect id="cat-dir" name="dir" defaultValue={filters.dir} className="min-h-11">
            <option value="asc">{t("dirAsc")}</option>
            <option value="desc">{t("dirDesc")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-page-size">{t("pageSize")}</Label>
          <NativeSelect id="cat-page-size" name="pageSize" defaultValue={String(filters.pageSize)} className="min-h-11">
            {[25, 50, 100].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </NativeSelect>
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
          <input name="lowStockOnly" type="checkbox" className="size-4" defaultChecked={filters.lowStockOnly} />
          {t("filterLowStock")}
        </label>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
          <input key={`attention:${filters.stockAttention}`} name="stockAttention" type="checkbox" className="size-4" defaultChecked={filters.stockAttention} />
          {tStores("filterAttention")}
        </label>
        <div className="flex flex-wrap items-end gap-2 sm:col-span-2">
          <Button type="submit" className="min-h-11 cursor-pointer">
            {t("applyFilters")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer">
                {t("columns")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {table
                .getAllColumns()
                .filter((c) => c.getCanHide())
                .map((column) => (
                  <DropdownMenuItem
                    key={column.id}
                    className="capitalize"
                    onSelect={(e) => {
                      e.preventDefault();
                      column.toggleVisibility(!column.getIsVisible());
                    }}
                  >
                    {column.getIsVisible() ? "✓ " : ""}
                    {column.id}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {canExport ? (
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" asChild>
              <a href={`/catalog/export?${exportQs}`}>
                <Download className="size-4" aria-hidden="true" />
                {t("exportCsv")}
              </a>
            </Button>
          ) : null}
        </div>
      </form>

      {selectedIds.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
          role="status"
        >
          <span className="text-sm tabular-nums">{t("selectedCount", { count: selectedIds.length })}</span>
          {canManage && taxCodes.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <NativeSelect
                aria-label={t("bulkTaxLabel")}
                value={bulkTax}
                onChange={(e) => setBulkTax(e.target.value)}
                disabled={pending}
                className="min-h-11 w-auto tabular-nums"
              >
                <option value="">{t("bulkTaxPick")}</option>
                <option value="none">
                  {tax?.defaultRate ? t("taxCodeNone", { rate: tax.defaultRate }) : t("taxCodeNoneNoRate")}
                </option>
                {taxCodes.map((c) => (
                  <option key={c.code} value={`code:${c.code}`}>
                    {t("taxCodeOption", { code: c.code, rate: c.rate })}
                  </option>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 cursor-pointer"
                disabled={pending || !bulkTax}
                onClick={onBulkTax}
              >
                {t("bulkTaxApply")}
              </Button>
            </div>
          ) : null}
          {canManageListings && stores.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <NativeSelect
                aria-label={tStores("bulkStore")}
                value={bulkStore}
                onChange={(e) => setBulkStore(e.target.value)}
                disabled={pending}
                className="min-h-11 w-auto max-w-full"
              >
                <option value="">{tStores("bulkPick")}</option>
                {stores.map((s) => (
                  <option key={s.ref} value={s.ref}>{storeLabel(s)}</option>
                ))}
              </NativeSelect>
              <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" disabled={pending || !bulkStore} onClick={() => onBulkListed(true)}>
                {tStores("bulkTick")}
              </Button>
              <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" disabled={pending || !bulkStore} onClick={() => onBulkListed(false)}>
                {tStores("bulkUntick")}
              </Button>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <input type="checkbox" className="size-4" checked={bulkVariants} disabled={pending} onChange={(e) => setBulkVariants(e.target.checked)} />
                {tStores("bulkVariants")}
              </label>
            </div>
          ) : null}
          {canManage ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="min-h-11 cursor-pointer"
              disabled={pending}
              onClick={onBulkDelete}
            >
              <Trash2 className="size-4" aria-hidden="true" />
              {t("bulkDelete")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {actionError ? <Alert variant="destructive">{actionError}</Alert> : null}
      {actionNotice ? <Alert variant="success">{actionNotice}</Alert> : null}

      <p className="text-sm text-muted-foreground tabular-nums">
        {t("resultCount", { from: list.total === 0 ? 0 : (list.page - 1) * list.pageSize + 1, to: Math.min(list.page * list.pageSize, list.total), total: list.total })}
      </p>

      <div className="overflow-x-auto rounded-md border border-border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id}>
                    {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns.length} className="text-muted-foreground">
                  {t(section === "products" ? "emptyProducts" : "emptyCatalog")}
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id} data-state={row.getIsSelected() ? "selected" : undefined}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground tabular-nums">
          {t("pageOf", { page: list.page, total: totalPages })}
        </span>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 cursor-pointer"
            disabled={list.page <= 1}
            onClick={() => pushFilters({ page: String(list.page - 1) })}
          >
            {t("prevPage")}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 cursor-pointer"
            disabled={list.page >= totalPages}
            onClick={() => pushFilters({ page: String(list.page + 1) })}
          >
            {t("nextPage")}
          </Button>
        </div>
      </div>

      {/* Keyed by target: the drawer's form state (bundle lines, units, alerts) is seeded from `detail`. */}
      <CatalogImportDrawer open={importOpen} onClose={() => setImportOpen(false)} />
      <ProductDrawer
        key={openNew ? `new-${section}-${variantOf ?? ""}` : (openProductId ?? "closed")}
        open={drawerOpen}
        mode={openNew ? "create" : openProductId ? "edit" : "closed"}
        newIsProduct={section === "products"}
        defaultExtraCosts={defaultExtraCosts}
        meta={list.meta}
        detail={detail}
        categories={facets.categories}
        canManage={canManage}
        canAdjust={canAdjust}
        canViewLedger={canViewLedger}
        canViewCost={canViewCost}
        tax={tax}
        justCreated={justCreated}
        onCreated={openCreated}
        historySlot={historySlot}
        channelsSlot={channelsSlot}
        variantParentId={variantOf}
        onClose={closeDrawer}
      />
    </div>
  );
}