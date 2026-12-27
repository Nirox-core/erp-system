import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { ZodError } from "zod";

import { getTenantDefaultExtraCosts } from "@/app/(dashboard)/catalog/actions";
import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CatalogWorkbench, type CatalogSection } from "@/components/catalog/catalog-workbench";
import { ProductChannelsTab } from "@/components/integrations/product-channels-tab";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { CatalogForbiddenError, getProductDetail, listCatalogFacets, listProducts, listWarehouses } from "@/lib/catalog/queries";
import { productListFiltersSchema, type ProductListFilters } from "@/lib/catalog/schemas";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { MarketplaceForbiddenError } from "@/lib/marketplace/queries";
import { listProductStores, listStoreOptions } from "@/lib/marketplace/store-queries";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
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

  let filters: ProductListFilters;
  let list;
  let section: CatalogSection;
  let sectionTotals: Record<CatalogSection, number>;
  let facets;
  let stores;
  try {
    const asked = productListFiltersSchema.parse({
      section: pickOne(raw.section) || undefined,
      itemKind: pickOne(raw.itemKind) || undefined,
      q: pickOne(raw.q),
      category: pickOne(raw.category),
      brand: pickOne(raw.brand),
      kind: pickOne(raw.kind),
      tax: pickOne(raw.tax) || undefined,
      store: pickOne(raw.store) || undefined,
      listing: pickOne(raw.listing) || undefined,
      stockAttention: pickOne(raw.stockAttention),
      lowStockOnly: pickOne(raw.lowStockOnly),
      sort: pickOne(raw.sort),
      dir: pickOne(raw.dir),
      page: pickOne(raw.page),
      pageSize: pickOne(raw.pageSize),
    });
    // Links from before the two sections: kind=bundle meant Products, and a link to one product opens where it lives.
    section = variantOf ? "items" : (asked.section ?? (asked.kind === "bundle" || detail?.product.isBundle ? "products" : "items"));
    const shared: ProductListFilters = { ...asked, kind: "all", itemKind: undefined, purpose: undefined };
    filters = section === "products" ? { ...shared, section } : { ...asked, section, kind: asked.kind === "bundle" ? "all" : asked.kind, purpose: undefined };
    const other: CatalogSection = section === "products" ? "items" : "products";
    let elsewhere: Awaited<ReturnType<typeof listProducts>>;
    [list, elsewhere, facets, stores] = await Promise.all([
      listProducts(filters),
      listProducts({ ...shared, section: other, page: 1, pageSize: 1 }),
      listCatalogFacets(),
      listStoreOptions(),
    ]);
    // A link that names no section (the tax code banner) opens where the matches are.
    if (!asked.section && !openNew && !detail && section === "items" && list.total === 0 && elsewhere.total > 0) {
      section = "products";
      filters = { ...shared, section };
      elsewhere = list;
      list = await listProducts(filters);
    }
    sectionTotals = section === "products" ? { products: list.total, items: elsewhere.total } : { items: list.total, products: elsewhere.total };
  } catch (err) {
    if (err instanceof CatalogForbiddenError) forbidden();
    if (err instanceof ZodError) {
      return (
        <Alert variant="destructive" className="max-w-3xl">
          {t("invalidFilters")}
        </Alert>
      );
    }
    throw err;
  }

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
        section={section}
        sectionTotals={sectionTotals}
        defaultExtraCosts={defaultExtraCosts}
        facets={facets}
        filters={filters}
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