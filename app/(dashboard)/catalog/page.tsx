import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";

import { getTenantDefaultExtraCosts } from "@/app/(dashboard)/catalog/actions";
import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CatalogWorkbench, type CatalogSection } from "@/components/catalog/catalog-workbench";
import { ProductChannelsTab } from "@/components/integrations/product-channels-tab";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { CATALOG_ITEM_LIST, CATALOG_PRODUCT_LIST, CatalogForbiddenError, getCatalogMeta, getProductDetail, listCatalogFacets, listWarehouses } from "@/lib/catalog/queries";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { MarketplaceForbiddenError } from "@/lib/marketplace/queries";
import { listProductStores, listStoreOptions } from "@/lib/marketplace/store-queries";
import type { RawSearchParams } from "@/lib/filter-input";
import { loadList, openDefault } from "@/lib/search/page";
import { normalizeTaxCode } from "@/lib/tax/engine";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/** What each section reads: an item's type and variants mean nothing for a Product, and no item is a bundle. */
function sectionParams(section: CatalogSection, raw: RawSearchParams): RawSearchParams {
  if (section === "products") return { ...raw, itemKind: undefined, kind: undefined };
  return { ...raw, kind: pickOne(raw.kind) === "bundle" ? undefined : raw.kind };
}

export default async function CatalogPage({ searchParams }: PageProps) {
  const session = await requirePagePermission("catalog.view", "/catalog");
  const t = await getTranslations("catalog");
  const raw = await searchParams;
  const openNew = pickOne(raw.new) === "1";
  const variantOf = openNew ? pickOne(raw.variantOf) : undefined;
  const productId = openNew ? undefined : pickOne(raw.productId);

  const detail = productId ? await getProductDetail(productId) : null;
  if (productId && !detail) {
    return (
      <Alert variant="destructive" className="max-w-3xl">
        {t("productNotFound")}
      </Alert>
    );
  }

  const named = pickOne(raw.section);
  const asked: CatalogSection | null = named === "items" || named === "products" ? named : null;
  // Links from before the two sections: kind=bundle meant Products, and a link to one product opens where it lives.
  let section: CatalogSection = variantOf ? "items" : (asked ?? (pickOne(raw.kind) === "bundle" || detail?.product.isBundle ? "products" : "items"));
  await openDefault(section === "products" ? "catalog_products" : "catalog_items", "main", { ...raw, section }, "/catalog");

  const load = (target: CatalogSection, params: RawSearchParams) =>
    loadList(target === "products" ? CATALOG_PRODUCT_LIST : CATALOG_ITEM_LIST, sectionParams(target, params), { role: session.role });
  const other: CatalogSection = section === "products" ? "items" : "products";
  const [first, second, facets, stores, meta, shell] = await Promise.all([
    load(section, raw),
    load(other, { ...raw, page: "1", pageSize: "1", groupBy: undefined }),
    listCatalogFacets(),
    listStoreOptions(),
    getCatalogMeta(),
    getShellData(),
  ]).catch((err: unknown) => {
    if (err instanceof CatalogForbiddenError) forbidden();
    throw err;
  });
  let [result, elsewhere] = [first, second];
  // A link that names no section (the tax code banner) opens where the matches are.
  if (!asked && !openNew && !detail && section === "items" && result.list?.total === 0 && (elsewhere.list?.total ?? 0) > 0) {
    section = "products";
    [result, elsewhere] = [await load(section, raw), result];
  }
  if (result.refused) return <ListRefused reason={result.refused} href={`/catalog?section=${section}`} />;
  const { list } = result;
  // `?tax=code:gst5` finds GST5; the chip and the tick in the panel then need the code as it is written in the settings.
  const { tax } = list.search.filters;
  const known = facets.tax?.usesCodes ? facets.tax.codes.map((c) => `code:${c.code}`) : [];
  if (tax) list.search.filters.tax = tax.map((v) => known.find((k) => normalizeTaxCode(k) === normalizeTaxCode(v)) ?? v);
  const elsewhereTotal = elsewhere.list?.total ?? 0;
  const sectionTotals: Record<CatalogSection, number> = section === "products" ? { products: list.total, items: elsewhereTotal } : { items: list.total, products: elsewhereTotal };

  const canManage = can(session.role, "catalog.manage");
  const canAdjust = can(session.role, "inventory.adjust");
  const canViewLedger = can(session.role, "inventory.ledger");
  const canExport = can(session.role, "catalog.export");
  const canViewCost = can(session.role, "catalog.view_cost");

  // Prefill of a new item or Product; null = could not be read, which the form says instead of leaving costs out silently.
  let defaultExtraCosts;
  if (openNew && canManage && canViewCost) {
    const defaults = await getTenantDefaultExtraCosts();
    defaultExtraCosts = defaults.ok ? defaults.data.lines : null;
  }
  const created = pickOne(raw.created);
  const justCreated = canManage && detail && (created === "saved" || created === "images_pending") ? created : null;

  const historySlot =
    productId && detail ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="product" entityId={productId} />
      </Suspense>
    ) : null;

  let channelsSlot: React.ReactNode | null = null;
  if (productId && detail && detail.product.itemKind === "goods") {
    try {
      const [data, warehouses] = await Promise.all([listProductStores(productId), listWarehouses()]);
      const { id, sku, isBundle, trackInventory, trackExpiry } = detail.product;
      channelsSlot = (
        <ProductChannelsTab
          product={{ id, sku, isBundle, trackInventory, trackExpiry }}
          data={data}
          warehouses={warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
          canManage={can(session.role, "listings.manage")}
          canAdjust={canAdjust}
        />
      );
    } catch (err) {
      if (!(err instanceof MarketplaceForbiddenError)) {
        console.error("[catalog] product stores failed", err);
      }
    }
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-4">
      <CatalogWorkbench
        list={list}
        meta={meta}
        timeZone={shell.tenant.timezone ?? "UTC"}
        section={section}
        sectionTotals={sectionTotals}
        defaultExtraCosts={defaultExtraCosts}
        facets={facets}
        stores={stores}
        canManageListings={can(session.role, "listings.manage")}
        canManage={canManage}
        canAdjust={canAdjust}
        canViewLedger={canViewLedger}
        canExport={canExport}
        canViewCost={canViewCost}
        detail={detail}
        openProductId={productId ?? null}
        openNew={openNew}
        justCreated={justCreated}
        historySlot={historySlot}
        channelsSlot={channelsSlot}
        variantOf={variantOf ?? null}
      />
    </div>
  );
}