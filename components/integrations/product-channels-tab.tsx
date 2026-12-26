"use client";

import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { saveStoreListingAction, setStoreListedAction } from "@/app/(dashboard)/integrations/store-actions";
import { ListingStatusBadge } from "@/components/integrations/listing-status-badge";
import { StockAdjustSheet } from "@/components/inventory/stock-adjust-sheet";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastSuccess } from "@/components/ui/toaster";
import { listingNeedsAction } from "@/lib/marketplace/display";
import { WEBSITE_QTY_MAX } from "@/lib/marketplace/store-schemas";
import { formatDateTime, formatNumber } from "@/lib/format";
import type { ProductStoreDTO, ProductStoresDTO } from "@/lib/marketplace/store-dto";

import { ChannelLabel } from "./channel-label";
import { StoreStockBadge, useStoreLabel } from "./store-label";

type Warehouse = { id: string; code: string; name: string };

/** Every store for one SKU: where it is listed, what the site shows, and whether that fits the stock we have. */
export function ProductChannelsTab({
  product,
  data,
  warehouses,
  canManage,
  canAdjust,
}: {
  product: { id: string; sku: string; isBundle: boolean; trackInventory: boolean; trackExpiry: boolean };
  data: ProductStoresDTO;
  warehouses: Warehouse[];
  canManage: boolean;
  canAdjust: boolean;
}) {
  const t = useTranslations("stores");
  const tInt = useTranslations("integrations");
  const [adjusting, setAdjusting] = useState(false);
  const canAddStock = canAdjust && product.trackInventory && !product.isBundle && warehouses.length > 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {canAddStock ? (
          <Button type="button" className="min-h-11" onClick={() => setAdjusting(true)}>{t("addStock")}</Button>
        ) : null}
        {canManage ? (
          <>
            <Button type="button" variant="outline" className="min-h-11" asChild>
              <Link href={`/integrations/listings?wizard=1&productId=${product.id}`}>{tInt("openWizard")}</Link>
            </Button>
            <Button type="button" variant="outline" className="min-h-11" asChild>
              <Link href="/integrations/stores">{t("manageStores")}</Link>
            </Button>
          </>
        ) : null}
      </div>
      {product.isBundle ? <p className="text-xs text-muted-foreground">{t("comboStockHint")}</p> : null}

      {data.stores.length === 0 ? (
        <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t("noStores")}</p>
      ) : (
        <>
          <p className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">{t("manualNote")}</p>
          <ul className="divide-y rounded-md border">
            {data.stores.map((row) => (
              // Keyed by version: a saved row starts again from what the server has, the others keep what is being typed.
              <StoreRow
                key={`${row.store.ref}:${row.updatedAt ?? "new"}`}
                productId={product.id}
                row={row}
                familySize={data.familySize}
                canManage={canManage}
              />
            ))}
          </ul>
        </>
      )}

      <StockAdjustSheet
        open={adjusting}
        row={null}
        preset={{ warehouseId: warehouses[0]?.id ?? "", productId: product.id, sku: product.sku, bucket: "available", quantityDelta: "", reason: "", movementType: "receipt", trackExpiry: product.trackExpiry }}
        warehouses={warehouses}
        onClose={() => setAdjusting(false)}
      />
    </div>
  );
}

function StoreRow({
  productId,
  row,
  familySize,
  canManage,
}: {
  productId: string;
  row: ProductStoreDTO;
  familySize: number;
  canManage: boolean;
}) {
  const t = useTranslations("stores");
  const tInt = useTranslations("integrations");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const label = useStoreLabel()(row.store);
  const locale = useLocale();
  const router = useRouter();
  const [listed, setListed] = useState(row.listed);
  const [url, setUrl] = useState(row.itemUrl ?? "");
  const [qty, setQty] = useState(row.websiteQty === null ? "" : String(row.websiteQty));
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const { store, sync } = row;
  const id = store.ref.replace(":", "-");
  const live = sync?.status === "live";
  const number = (value: number | null) => (value === null ? "—" : formatNumber(String(value), locale));

  function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const typed = qty.trim();
    if (listed && typed !== "" && !(/^\d{1,7}$/.test(typed) && Number(typed) <= WEBSITE_QTY_MAX)) {
      setError(t("qtyInvalid"));
      return;
    }
    setError(null);
    startTransition(async () => {
      const res = await saveStoreListingAction({
        productId,
        store: store.ref,
        listed,
        // The link field is hidden when unticked, so what was typed there cannot block the save.
        itemUrl: listed ? url : row.itemUrl,
        websiteQty: listed && typed !== "" ? Number(typed) : null,
        expectedUpdatedAt: row.updatedAt,
      });
      if (!res.ok) {
        setError(res.fieldErrors?.itemUrl ? t("urlInvalid") : res.fieldErrors?.websiteQty ? t("qtyInvalid") : message(res));
        return;
      }
      toastSuccess(t("listingSaved", { name: label }));
      router.refresh();
    });
  }

  function tickAll() {
    setError(null);
    startTransition(async () => {
      const res = await setStoreListedAction({ store: store.ref, listed: true, productIds: [productId], includeVariants: true });
      if (!res.ok) setError(message(res));
      else toastSuccess(t("bulkDone", { count: res.data.changed }));
      router.refresh();
    });
  }

  return (
    <li className="space-y-3 px-4 py-3" data-testid={`store-${id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
          {store.kind === "manual" ? (
            <span className="break-words">{store.name}</span>
          ) : (
            <ChannelLabel channel={store.channel} region={store.region} connectorId={store.connectorId} />
          )}
          {store.kind === "channel" && store.sandbox ? <span className="text-xs font-normal text-muted-foreground">{tInt("modeSandbox")}</span> : null}
        </div>
        {row.status ? <StoreStockBadge status={row.status} /> : <span className="text-xs text-muted-foreground">{t("notListed")}</span>}
      </div>

      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-4">
        <Fact label={t("weHave")} value={number(row.available)} />
        <Fact label={t("onWebsite")} value={number(row.websiteQty)} />
        <div className="col-span-2">
          <dt className="text-muted-foreground">{t("lastChecked")}</dt>
          <dd className="tabular-nums">{row.lastCheckedAt ? formatDateTime(row.lastCheckedAt, locale) : t("never")}</dd>
        </div>
      </dl>

      {sync ? (
        <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{t("syncTitle")}</span>
            <ListingStatusBadge status={sync.status} onActionRequired={() => router.push(`/integrations/listings?listingId=${sync.listingId}`)} />
            <span className="break-all font-mono tabular-nums text-muted-foreground">{sync.externalSku}</span>
          </div>
          {listingNeedsAction(sync.status) && (sync.errorMessage || sync.errorCode) ? (
            <p className="break-words text-amber-700 dark:text-amber-400">{sync.errorMessage ?? sync.errorCode}</p>
          ) : null}
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-3">
            <Fact label={t("lastSent")} value={number(sync.lastSentQty)} />
            {live ? <Fact label={t("shouldSend")} value={number(sync.toSendQty)} /> : null}
            <div>
              <dt className="text-muted-foreground">{t("lastSentAt")}</dt>
              <dd className="tabular-nums">{sync.lastSentAt ? formatDateTime(sync.lastSentAt, locale) : t("never")}</dd>
            </div>
          </dl>
          <Link href={`/integrations/listings?listingId=${sync.listingId}`} className="inline-flex min-h-11 items-center underline underline-offset-4">
            {tInt("viewListing")}
          </Link>
        </div>
      ) : null}

      {row.itemUrl ? (
        <a href={row.itemUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 max-w-full items-center gap-1 text-xs underline underline-offset-4">
          <span className="truncate">{t("openItem")}</span>
          <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
        </a>
      ) : null}

      {canManage ? (
        <form onSubmit={save} noValidate>
          <fieldset disabled={pending} className="space-y-3">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={listed} onChange={(e) => setListed(e.target.checked)} />
              {t(store.kind === "manual" ? "listedHere" : "listedByHand", { name: label })}
            </label>
            {listed ? (
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor={`qty-${id}`}>{t("websiteQty")}</Label>
                  <Input id={`qty-${id}`} inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} className="min-h-11 tabular-nums" autoComplete="off" />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`url-${id}`}>{t("itemUrl")}</Label>
                  <Input id={`url-${id}`} type="url" inputMode="url" maxLength={500} placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} className="min-h-11" />
                </div>
              </div>
            ) : null}
            {error ? <Alert variant="destructive">{error}</Alert> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="outline" className="min-h-11">{pending ? tCommon("saving") : t("saveListing")}</Button>
              {row.listed && familySize > 1 ? (
                <Button type="button" variant="outline" className="min-h-11" onClick={tickAll}>
                  <span className="tabular-nums">{t("tickAllVariants", { count: familySize })}</span>
                </Button>
              ) : null}
            </div>
          </fieldset>
        </form>
      ) : null}
    </li>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}
