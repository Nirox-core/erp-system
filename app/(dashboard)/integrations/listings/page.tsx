import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { ZodError } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { ListingsWorkbench } from "@/components/integrations/listings-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { AI_CREDIT_COST } from "@/lib/ai/runtime";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getProductDetail, listProducts, listWarehouses } from "@/lib/catalog/queries";
import {
  MarketplaceForbiddenError,
  getChannelListing,
  getConnectorCatalog,
  listChannelConnections,
  listChannelListings,
} from "@/lib/marketplace/queries";
import { listingFiltersSchema } from "@/lib/marketplace/schemas";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type PageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export default async function IntegrationsListingsPage({ searchParams }: PageProps) {
  const session = await requirePagePermission("channels.view", "/integrations/listings");
  const t = await getTranslations("integrations");
  const raw = await searchParams;
  const listingId = pickOne(raw.listingId);
  const openWizard = pickOne(raw.wizard) === "1";
  const presetProductId = pickOne(raw.productId);

  let filters;
  let list;
  try {
    filters = listingFiltersSchema.parse({
      connectionId: pickOne(raw.connectionId),
      status: pickOne(raw.status),
      q: pickOne(raw.q),
      page: pickOne(raw.page),
      pageSize: pickOne(raw.pageSize),
    });
    list = await listChannelListings(filters);
  } catch (err) {
    if (err instanceof MarketplaceForbiddenError) forbidden();
    if (err instanceof ZodError) {
      return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
    }
    throw err;
  }

  const canManage = can(session.role, "listings.manage");
  const [connections, catalog, shell, detail] = await Promise.all([
    listChannelConnections(),
    Promise.resolve(getConnectorCatalog()),
    getShellData(),
    listingId ? getChannelListing(listingId) : null,
  ]);

  const catalogByConnector = new Map(catalog.map((c) => [c.id, c]));

  const products = canManage
    ? await listProducts({ page: 1, pageSize: 20, kind: "simple", purpose: "publish" }).then((r) =>
        r.rows.map((p) => ({
          id: p.id,
          sku: p.sku,
          name: p.name,
          sellingPrice: p.sellingPrice,
          currency: r.meta.currency,
          trackExpiry: p.trackExpiry,
        }))
      )
    : [];
  if (canManage && openWizard && presetProductId && !products.some((product) => product.id === presetProductId)) {
    const preset = await getProductDetail(presetProductId).catch((err: unknown) => {
      console.error("[listings] preset product lookup failed", err);
      return null;
    });
    if (preset && !preset.product.isBundle) {
      products.unshift({
        id: preset.product.id,
        sku: preset.product.sku,
        name: preset.product.name,
        sellingPrice: preset.product.sellingPrice,
        currency: preset.meta.currency,
        trackExpiry: preset.product.trackExpiry,
      });
    }
  }

  const warehouses = canManage && can(session.role, "inventory.adjust") ? await listWarehouses().then((rows) => rows.map((w) => ({ id: w.id, code: w.code, name: w.name }))) : [];

  const historySlot =
    listingId && detail ? (
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <EntityHistoryTab entityType="channel_listing" entityId={listingId} />
      </Suspense>
    ) : null;

  return (
    <ListingsWorkbench
      list={list}
      filters={filters}
      connections={connections}
      catalog={catalog}
      products={products}
      defaultCurrency={shell.tenant.baseCurrency}
      initialWizard={canManage && openWizard}
      initialProductId={presetProductId ?? null}
      canManage={canManage}
      warehouses={warehouses}
      aiListingCost={AI_CREDIT_COST.listing_optimizer}
      detail={detail}
      catalogByConnector={catalogByConnector}
      historySlot={historySlot}
    />
  );
}