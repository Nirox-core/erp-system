import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { ZodError } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CatalogWorkbench } from "@/components/catalog/catalog-workbench";
import { ProductChannelsTab } from "@/components/integrations/product-channels-tab";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { CatalogForbiddenError, getProductDetail, listCatalogFacets, listProducts, listWarehouses } from "@/lib/catalog/queries";
import { productListFiltersSchema } from "@/lib/catalog/schemas";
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

  let filters;
  let list;
  let facets;
  let stores;
  try {
    filters = productListFiltersSchema.parse({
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
    [list, facets, stores] = await Promise.all([listProducts(filters), listCatalogFacets(), listStoreOptions()]);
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

  const detail = productId ? await getProductDetail(productId) : null;
  if (productId && !detail && !openNew) {
    return (
      <Alert variant="destructive" className="max-w-3xl">
        {t("productNotFound")}
      </Alert>
    );
  }

  const pickerProducts = canManage
    ? (await listProducts({ page: 1, pageSize: 100, purpose: "component" })).rows.map((p) => ({ id: p.id, sku: p.sku, name: p.name }))
    : [];
  const created = pickOne(raw.created);
  const justCreated = canManage && detail && (created === "saved" || created === "images_pending") ? created : null;

  const historySlot =
    productId && detail ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="product" entityId={productId} />
      </Suspense>
    ) : null;

  let channelsSlot: React.ReactNode | null = null;
  if (productId && detail) {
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
        pickerProducts={pickerProducts}
        historySlot={historySlot}
        channelsSlot={channelsSlot}
        variantOf={variantOf ?? null}
      />
    </div>
  );
}