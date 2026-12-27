"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { Download, FileUp, PackagePlus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { deleteProductAction, setProductTaxCodesAction } from "@/app/(dashboard)/catalog/actions";
import { setStoreListedAction } from "@/app/(dashboard)/integrations/store-actions";
import { useStoreLabel } from "@/components/integrations/store-label";
import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { RowCheckbox } from "@/components/search/row-checkbox";
import { useListSearch } from "@/components/search/use-list-search";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { SearchPanel } from "@/components/ui/search-panel";
import type { ExtraCostLine } from "@/lib/catalog/cost-math";
import type { ProductDTO, ProductListResult } from "@/lib/catalog/dto";
import type { CatalogFacets } from "@/lib/catalog/queries";
import { countsStock } from "@/lib/catalog/stock-counted";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StoreOption } from "@/lib/marketplace/store-dto";
import type { ListPage } from "@/lib/search/page";
import { searchToParams } from "@/lib/search/state";
import { setFilter } from "@/lib/search/ui";
import { taxCodeState } from "@/lib/tax/rates";

import { ItemTypeBadge } from "@/components/catalog/item-type-badge";
import { StockingBadges } from "@/components/inventory/batch-badges";

import { CatalogImportDrawer } from "./catalog-import-drawer";
import { ProductDrawer } from "./product-drawer";

export type CatalogSection = "items" | "products";

/** Column -> sort of the list. */
const SORTS = { sku: "sku", name: "name", available: "available", sellingPrice: "sellingPrice", updated: "updatedAt" };
const HIDDEN_COLUMNS = ["updated"];
/** Products are always "put together from items", so these two mean something for items only. */
const ITEMS_ONLY = ["itemKind", "kind"];
const NO_FILTERS: readonly string[] = [];
const productId = (row: ProductDTO) => row.id;

export function CatalogWorkbench({
  list,
  meta,
  section,
  sectionTotals,
  defaultExtraCosts,
  facets,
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
  timeZone,
}: {
  list: ListPage<ProductDTO>;
  meta: ProductListResult["meta"];
  section: CatalogSection;
  /** Matches of the current filters in each section, so a search never looks empty when the match is next door. */
  sectionTotals: Record<CatalogSection, number>;
  defaultExtraCosts: ExtraCostLine[] | null | undefined;
  facets: CatalogFacets;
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
  timeZone: string;
}) {
  const t = useTranslations("catalog");
  const tCommon = useTranslations("common");
  const tErrors = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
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

  const currency = meta.currency;
  const { tax } = facets;
  const taxCodes = tax?.usesCodes ? tax.codes : [];
  // Opened from a link without one: closing a drawer or filtering must not change the section on screen.
  const pinned = useMemo(() => ({ section }), [section]);
  const searchParams = useSearchParams();
  const search = useListSearch(list, pinned);
  const { patch } = search;
  const options = useMemo(
    () => ({
      kind: [{ value: "simple", label: t("kindSimple") }, { value: "parent", label: t("kindParent") }, { value: "variant", label: t("kindVariant") }],
      tax: [
        { value: "none", label: t("taxFilterNone") }, { value: "unknown", label: t("taxFilterUnknown") },
        ...(tax?.usesCodes ? tax.codes : []).map((c) => ({ value: `code:${c.code}`, label: t("taxCodeOption", { code: c.code, rate: c.rate }) })),
      ],
      category: facets.categories.map((c) => ({ value: c, label: c })),
      brand: facets.brands.map((b) => ({ value: b, label: b })),
      store: stores.map((s) => ({ value: s.ref, label: storeLabel(s) })),
    }),
    [facets, storeLabel, stores, t, tax]
  );

  /** The other section with the same search, less what only items have. */
  function sectionHref(target: CatalogSection): string {
    const shared = ITEMS_ONLY.reduce((state, key) => setFilter(state, key, []), list.search);
    const next = searchToParams(list.listKey, target === section ? list.search : shared);
    next.set("section", target);
    // Without a search the tab is a bare link, so that it opens with the default favourite.
    if (searchParams.has("pageSize")) next.set("pageSize", String(list.pageSize));
    return `/catalog?${next.toString()}`;
  }

  const columns = useMemo<ColumnDef<ProductDTO>[]>(() => {
    const cols: ColumnDef<ProductDTO>[] = [
      {
        id: "select",
        header: ({ table }) => (
          <RowCheckbox
            checked={table.getIsAllPageRowsSelected()}
            onChange={table.getToggleAllPageRowsSelectedHandler()}
            aria-label={t("selectAllOnPage")}
          />
        ),
        cell: ({ row }) => (
          <RowCheckbox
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
            className="min-h-11 cursor-pointer whitespace-nowrap text-left font-mono text-sm tabular-nums underline-offset-2 hover:underline"
            onClick={() => patch({ productId: row.original.id, new: undefined, tab: undefined })}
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
            <span className="flex flex-row flex-wrap items-center gap-1">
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
    cols.push({ id: "updated", header: t("sortUpdated"), cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{formatDate(row.original.updatedAt, locale, timeZone)}</span> });
    return cols;
  }, [canViewCost, currency, locale, patch, t, tax, timeZone, tBatches, tCommon]);

  const table = useListTable({ list, search, options, columns, rowId: productId, sorts: SORTS, hidden: HIDDEN_COLUMNS });
  const { selected: selectedRows, clearSelection } = table;
  const selectedIds = selectedRows.map((r) => r.id);
  const exportParams = searchToParams(list.listKey, list.search);
  exportParams.set("section", section);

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
        clearSelection();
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
        clearSelection();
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
        clearSelection();
        setBulkVariants(false);
      }
      router.refresh();
    });
  }

  const drawerOpen = openNew || Boolean(openProductId);

  function closeDrawer() {
    patch({ productId: undefined, tab: undefined, new: undefined, variantOf: undefined, created: undefined });
  }

  /** Opens the new product in edit mode, where stock can be added. */
  function openCreated(productId: string, outcome: "saved" | "images_pending") {
    patch({ new: undefined, variantOf: undefined, productId, created: outcome });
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
              onClick={() => patch({ new: "1", productId: undefined, tab: undefined, variantOf: undefined, created: undefined })}
            >
              <PackagePlus className="size-4" aria-hidden="true" />
              {t(section === "products" ? "newProduct" : "newItem")}
            </Button>
          </div>
        ) : null}
      </header>

      <nav aria-label={t("sectionsLabel")} className="space-y-1">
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

      <SearchPanel search={search} options={options} label={t("filterSearch")} placeholder={t("filterSearchHint")} hidden={section === "products" ? ITEMS_ONLY : NO_FILTERS} />

      <div className="flex flex-wrap items-center gap-2">
        <ColumnsMenu table={table.table} />
        {canExport ? (
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" asChild>
            <a href={`/catalog/export?${exportParams}`}>
              <Download className="size-4" aria-hidden="true" />
              {t("exportCsv")}
            </a>
          </Button>
        ) : null}
      </div>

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

      <ListTable state={table} empty={t(section === "products" ? "emptyProducts" : "emptyCatalog")} />
      <ListPager list={list} search={search} />

      {/* Keyed by target: the drawer's form state (bundle lines, units, alerts) is seeded from `detail`. */}
      <CatalogImportDrawer open={importOpen} onClose={() => setImportOpen(false)} />
      <ProductDrawer
        key={openNew ? `new-${section}-${variantOf ?? ""}` : (openProductId ?? "closed")}
        open={drawerOpen}
        mode={openNew ? "create" : openProductId ? "edit" : "closed"}
        newIsProduct={section === "products"}
        defaultExtraCosts={defaultExtraCosts}
        meta={meta}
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