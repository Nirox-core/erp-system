"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";

import { ListingStatusBadge } from "@/components/integrations/listing-status-badge";
import { Button } from "@/components/ui/button";
import type { ListingDTO } from "@/lib/marketplace/dto";

import { ChannelLabel } from "./channel-label";

export function ProductChannelsTab({
  listings,
  canManage,
  productId,
}: {
  listings: ListingDTO[];
  canManage: boolean;
  productId?: string;
}) {
  const t = useTranslations("integrations");
  if (listings.length === 0) {
    return (
      <div className="space-y-3 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
        <p>{t("productNoChannels")}</p>
        {canManage ? (
          <Button type="button" className="min-h-11" asChild>
            <Link href={productId ? `/integrations/listings?wizard=1&productId=${productId}` : "/integrations/listings"}>{t("openWizard")}</Link>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <ul className="divide-y rounded-md border">
      {listings.map((l) => (
        <li key={l.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <ChannelLabel channel={l.channel} region={l.region} connectorId={l.connectorId} />
            <p className="mt-1 font-mono text-xs tabular-nums text-muted-foreground">{l.externalSku}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ListingStatusBadge status={l.status} />
            {canManage && productId ? (
              <Button type="button" variant="outline" className="min-h-11" asChild>
                <Link href={`/integrations/listings?wizard=1&productId=${productId}`}>{t("openWizard")}</Link>
              </Button>
            ) : null}
            <Button type="button" variant="outline" className="min-h-11" asChild>
              <Link href={`/integrations/listings?listingId=${l.id}`}>{t("viewListing")}</Link>
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}