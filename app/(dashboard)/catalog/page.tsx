import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { ZodError } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CatalogWorkbench } from "@/components/catalog/catalog-workbench";
import { ProductChannelsTab } from "@/components/integrations/product-channels-tab";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { CatalogForbiddenError, getProductDetail, listCatalogFacets, listProducts, listTaxProfileOptions } from "@/lib/catalog/queries";
import { productListFiltersSchema } from "@/lib/catalog/schemas";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { MarketplaceForbiddenError, listProductChannelListings } from "@/lib/marketplace/queries";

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
  try {
    filters = productListFiltersSchema.parse({
      q: pickOne(raw.q),
      category: pickOne(raw.category),
      brand: pickOne(raw.brand),
      kind: pickOne(raw.kind),
      lowStockOnly: pickOne(raw.lowStockOnly),
      sort: pickOne(raw.sort),
      dir: pickOne(raw.dir),
      page: pickOne(raw.page),
      pageSize: pickOne(raw.pageSize),
    });
    [list, facets] = await Promise.all([listProducts(filters), listCatalogFacets()]);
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

  const [taxProfiles, pickerProducts] = canManage
    ? await Promise.all([
        listTaxProfileOptions().catch((err) => {
          console.error("[catalog] tax profile options failed", err);
          return [];
        }),
        listProducts({ page: 1, pageSize: 100, kind: "simple" }).then((r) =>
          r.rows.map((p) => ({ id: p.id, sku: p.sku, name: p.name }))
        ),
      ])
    : [[], []];

  const historySlot =
    productId && detail ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="product" entityId={productId} />
      </Suspense>
    ) : null;

  let channelsSlot: React.ReactNode | null = null;
  if (productId && detail) {
    try {
      const listings = await listProductChannelListings(productId);
      channelsSlot = (
        <ProductChannelsTab listings={listings} canManage={can(session.role, "listings.manage")} productId={productId} />
      );
    } catch (err) {
      if (!(err instanceof MarketplaceForbiddenError)) {
        console.error("[catalog] product channel listings failed", err);
      }
    }
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-4">
      <CatalogWorkbench
        list={list}
        facets={facets}
        filters={filters}
        canManage={canManage}
        canAdjust={canAdjust}
        canExport={canExport}
        canViewCost={canViewCost}
        detail={detail}
        openProductId={productId ?? null}
        openNew={openNew}
        taxProfiles={taxProfiles}
        pickerProducts={pickerProducts}
        historySlot={historySlot}
        channelsSlot={channelsSlot}
        variantOf={variantOf ?? null}
      />
    </div>
  );
}