"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";

import {
  deactivateListingAction,
  pushListingInventoryAction,
  queueListingUpdateAction,
  saveSkuMappingAction,
  updateListingAction,
} from "@/app/(dashboard)/integrations/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { listingBusy, listingNeedsAction } from "@/lib/marketplace/display";
import type { ConnectorCatalogEntry, ListingDTO } from "@/lib/marketplace/dto";

import { ChannelLabel } from "./channel-label";
import { ListingStatusBadge } from "./listing-status-badge";

function idempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function ListingDetailDrawer({
  listing,
  catalogEntry,
  canManage,
  historySlot,
  onClose,
}: {
  listing: ListingDTO | null;
  catalogEntry: ConnectorCatalogEntry | null;
  canManage: boolean;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("integrations");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<"details" | "history">("details");
  const [dirty, setDirty] = useState(false);
  // The drawer stays mounted: each opening starts on the details, without the last listing's messages.
  const [shownId, setShownId] = useState(listing?.id);
  if (listing?.id !== shownId) {
    setShownId(listing?.id);
    setTab("details");
    setError(null);
    setSuccess(null);
    setDirty(false);
  }

  const needsAction = listing ? listingNeedsAction(listing.status) : false;
  const queued = listing ? listingBusy(listing) : false;
  const readOnly = !canManage || queued;

  function onSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!listing || readOnly) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const attrs: Record<string, string | number | boolean | null> = {};
      for (const [key, val] of Object.entries(listing.attributes)) {
        if (typeof val === "string" || typeof val === "number" || typeof val === "boolean" || val === null) {
          attrs[key] = val;
        }
      }
      if (catalogEntry) {
        for (const field of catalogEntry.attributes) {
          const raw = fd.get(`attr_${field.key}`);
          if (typeof raw === "string" && raw.trim() !== "") {
            if (field.kind === "integer") attrs[field.key] = Number.parseInt(raw, 10);
            else if (field.kind === "boolean") attrs[field.key] = raw === "true";
            else attrs[field.key] = raw.trim();
          } else if (raw !== null) {
            // Cleared: a value the marketplace refused must not be sent again.
            delete attrs[field.key];
          }
        }
      }
      const listingRes = await updateListingAction({
        listingId: listing.id,
        title: String(fd.get("title") ?? "").trim() || null,
        sellingPrice: String(fd.get("sellingPrice") ?? "").trim() || null,
        mrp: String(fd.get("mrp") ?? "").trim() || null,
        currency: listing.currency,
        attributes: attrs,
        expectedUpdatedAt: listing.updatedAt,
      });
      if (!listingRes.ok) {
        setError(message(listingRes));
        return;
      }
      const mapRes = await saveSkuMappingAction({
        mappingId: listing.skuMappingId,
        connectionId: listing.connectionId,
        productId: listing.productId,
        externalSku: String(fd.get("externalSku") ?? listing.externalSku),
        externalListingId: String(fd.get("externalListingId") ?? "").trim() || null,
        bufferStock: fd.get("bufferStock") ? Number(fd.get("bufferStock")) : null,
        maxListingQty: fd.get("maxListingQty") ? Number(fd.get("maxListingQty")) : null,
        inventorySyncEnabled: fd.get("inventorySyncEnabled") === "on",
      });
      if (!mapRes.ok) {
        setError(message(mapRes));
        return;
      }
      setDirty(false);
      setSuccess(tCommon("saved"));
      router.refresh();
    });
  }

  function runOp(op: "queue" | "deactivate" | "push") {
    if (!listing || !canManage || queued) return;
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const key = idempotencyKey();
      const res =
        op === "queue"
          ? await queueListingUpdateAction({ listingId: listing.id, idempotencyKey: key })
          : op === "deactivate"
            ? await deactivateListingAction({ listingId: listing.id, idempotencyKey: key })
            : await pushListingInventoryAction({ listingId: listing.id, idempotencyKey: key });
      if (!res.ok) setError(message(res));
      else {
        setSuccess(t("operationQueued"));
        router.refresh();
      }
    });
  }

  return (
    <Sheet open={listing !== null} onOpenChange={(next) => !next && onClose()}>
      <SheetContent key={listing?.id ?? "closed"} className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle className="pr-8 font-mono tabular-nums">{listing?.productSku}</SheetTitle>
          <SheetDescription className="pr-8">{listing?.productName}</SheetDescription>
          {listing ? (
            <div className="flex justify-center sm:justify-start">
              <ListingStatusBadge
                status={listing.status}
                onActionRequired={() => {
                  // A hidden panel cannot take the focus.
                  flushSync(() => setTab("details"));
                  errorRef.current?.scrollIntoView({ block: "nearest" });
                  errorRef.current?.focus();
                }}
              />
            </div>
          ) : null}
        </SheetHeader>

        <div className="flex shrink-0 gap-1 border-b px-4 py-2" role="tablist" aria-label={t("listingTabs")}>
          {(["details", "history"] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`ld-tab-${id}`}
              aria-controls="ld-panel"
              aria-selected={tab === id}
              className={`min-h-11 flex-1 rounded-md border px-2 text-sm font-medium ${tab === id ? "border-border bg-muted" : "border-transparent text-muted-foreground"}`}
              onClick={() => setTab(id)}
            >
              {t(`listingTab_${id}`)}
            </button>
          ))}
        </div>

        <div id="ld-panel" role="tabpanel" aria-labelledby={`ld-tab-${tab}`} className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {error ? <Alert variant="destructive" className="mb-3">{error}</Alert> : null}
          {success ? <Alert variant="success" className="mb-3">{success}</Alert> : null}
          {queued ? <Alert className="mb-3">{t("listingQueuedReadOnly")}</Alert> : null}

          {tab === "history" ? historySlot : null}

          {listing ? (
            // Hidden, not unmounted, on the other tab, so typed but unsaved edits are kept.
            <div hidden={tab !== "details"}>
              {needsAction || listing.validationErrors.length > 0 ? (
                <div
                  ref={errorRef}
                  tabIndex={-1}
                  role="group"
                  aria-labelledby="listing-error-title"
                  data-testid="listing-error"
                  className="mb-4 space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm dark:border-amber-900 dark:bg-amber-950"
                >
                  <p id="listing-error-title" className="font-medium">{t(listing.status === "error" ? "listingFailed" : "validationErrors")}</p>
                  {listing.validationErrors.length > 0 ? (
                    <ul className="list-disc space-y-1 pl-4">
                      {listing.validationErrors.map((v, i) => (
                        <li key={`${v.code}-${i}`} className="break-words">
                          {v.field ? `${v.field}: ` : ""}
                          {v.message || v.code} <ErrorCode code={v.code} />
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="break-words">
                      {listing.lastErrorMessage ?? t("listingErrorUnknown")} {listing.lastErrorCode ? <ErrorCode code={listing.lastErrorCode} /> : null}
                    </p>
                  )}
                  {needsAction && canManage && !queued ? <p className="text-xs">{t(listing.status === "error" && listing.onChannel ? "listingRetryHint" : "listingFixHint", { action: t("sendAgain") })}</p> : null}
                </div>
              ) : null}

              <form onSubmit={onSave} onChange={() => setDirty(true)} className="space-y-4">
                <fieldset disabled={readOnly || pending} className="space-y-4">
                  <ChannelLabel channel={listing.channel} region={listing.region} connectorId={listing.connectorId} />
                  <div className="space-y-1.5">
                    <Label htmlFor="externalSku">{t("fieldExternalSku")}</Label>
                    <Input id="externalSku" name="externalSku" defaultValue={listing.externalSku} className="min-h-11 font-mono" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="externalListingId">{t("fieldExternalListingId")}</Label>
                    <Input
                      id="externalListingId"
                      name="externalListingId"
                      defaultValue={listing.externalListingId ?? ""}
                      className="min-h-11 font-mono tabular-nums"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="title">{t("fieldTitle")}</Label>
                    <Input id="title" name="title" defaultValue={listing.title ?? ""} className="min-h-11" />
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="sellingPrice">{t("fieldSellingPrice")}</Label>
                      <Input
                        id="sellingPrice"
                        name="sellingPrice"
                        defaultValue={listing.sellingPrice ?? ""}
                        className="min-h-11 tabular-nums font-mono"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="mrp">{t("fieldMrp")}</Label>
                      <Input id="mrp" name="mrp" defaultValue={listing.mrp ?? ""} className="min-h-11 tabular-nums font-mono" />
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="bufferStock">{t("fieldBufferStock")}</Label>
                      <Input id="bufferStock" name="bufferStock" type="number" min={0} defaultValue={listing.bufferStock ?? ""} className="min-h-11 tabular-nums" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="maxListingQty">{t("fieldMaxListingQty")}</Label>
                      <Input id="maxListingQty" name="maxListingQty" type="number" min={1} defaultValue={listing.maxListingQty ?? ""} className="min-h-11 tabular-nums" />
                    </div>
                  </div>
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input type="checkbox" name="inventorySyncEnabled" defaultChecked={listing.inventorySyncEnabled} className="size-4" />
                    {t("fieldInventorySync")}
                  </label>
                  {catalogEntry?.attributes.map((field) => (
                    <div key={field.key} className="space-y-1.5">
                      <Label htmlFor={`attr-${field.key}`}>{field.key}</Label>
                      <Input
                        id={`attr-${field.key}`}
                        name={`attr_${field.key}`}
                        defaultValue={String(listing.attributes[field.key] ?? "")}
                        className="min-h-11 font-mono text-sm"
                      />
                    </div>
                  ))}
                  {canManage && !readOnly ? (
                    <Button type="submit" className="min-h-11 w-full">
                      {pending ? <Loader2 className="size-4 animate-spin" /> : null}
                      {tCommon("save")}
                    </Button>
                  ) : null}
                </fieldset>
              </form>

              {canManage && !readOnly ? (
                <div className="mt-4 flex flex-col gap-2 border-t pt-4">
                  {dirty ? <p className="text-xs text-muted-foreground">{t("saveBeforeSending")}</p> : null}
                  <Button type="button" variant="outline" className="min-h-11" disabled={pending || dirty} onClick={() => runOp("queue")}>
                    {t(needsAction ? "sendAgain" : "queueUpdate")}
                  </Button>
                  {needsAction ? null : (
                    <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => runOp("push")}>
                      {t("pushInventory")}
                    </Button>
                  )}
                  {needsAction && !listing.onChannel ? null : (
                    <Button type="button" variant="destructive" className="min-h-11" disabled={pending} onClick={() => runOp("deactivate")}>
                      {t("deactivateListing")}
                    </Button>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function ErrorCode({ code }: { code: string }) {
  return <code className="break-all font-mono text-xs tabular-nums">({code})</code>;
}