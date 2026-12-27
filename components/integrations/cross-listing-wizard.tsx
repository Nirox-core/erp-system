"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState, useTransition } from "react";

import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { publishListingAction, saveListingDraftAction } from "@/app/(dashboard)/integrations/actions";
import { getPublishStockAction } from "@/app/(dashboard)/integrations/store-actions";
import { StockAdjustSheet } from "@/components/inventory/stock-adjust-sheet";
import { ListingOptimizer } from "@/components/ai/listing-optimizer";
import { useAiRequest } from "@/components/ai/use-ai-request";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { useActionMessage } from "@/components/settings/use-action-message";
import { ChannelLabel } from "@/components/integrations/channel-label";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CONNECTORS } from "@/adapters/marketplace/registry";
import type { ListingDraftDto } from "@/lib/ai/dto";
import { LISTING_MARKETPLACES } from "@/lib/ai/schemas";
import type { ConnectionDTO, ConnectorCatalogEntry } from "@/lib/marketplace/dto";
import type { PublishStockDTO } from "@/lib/marketplace/store-dto";

import { PublishStock } from "./publish-stock";

type ProductPick = { id: string; sku: string; name: string; sellingPrice: string | null; currency: string | null; trackExpiry: boolean };

type OverrideDraft = {
  title: string;
  sellingPrice: string;
  mrp: string;
  shippingFee: string;
  bufferStock: string;
  maxListingQty: string;
  attributes: Record<string, string>;
};

function idempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function emptyOverride(p: ProductPick): OverrideDraft {
  return {
    title: p.name,
    sellingPrice: p.sellingPrice ?? "",
    mrp: "",
    shippingFee: "",
    bufferStock: "", // blank keeps the mapping's own buffer, or the channel default
    maxListingQty: "",
    attributes: {},
  };
}

export function CrossListingWizard({
  open,
  onOpenChange,
  connections,
  catalog,
  products,
  initialProductId,
  defaultCurrency,
  aiListingCost,
  warehouses,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connections: ConnectionDTO[];
  catalog: ConnectorCatalogEntry[];
  products: ProductPick[];
  initialProductId?: string | null;
  defaultCurrency: string | null;
  aiListingCost: number;
  warehouses: { id: string; code: string; name: string }[];
}) {
  const t = useTranslations("integrations");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("errors");
  const message = useActionMessage();
  const router = useRouter();
  const [step, setStep] = useState(0);
  const [productId, setProductId] = useState(initialProductId ?? "");
  const [picked, setPicked] = useState<ProductPick | null>(null);
  const [selectedConnections, setSelectedConnections] = useState<string[]>([]);
  const [overrides, setOverrides] = useState<Record<string, OverrideDraft>>({});
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<{ connectionId: string; ok: boolean; published?: boolean; skipped?: boolean; replaced?: boolean; error?: string }[]>([]);

  /** Kept here, not in the step, so a paid draft survives Back and Continue. */
  const [aiDrafts, setAiDrafts] = useState<Record<string, ListingDraftDto>>({});
  const aiRequest = useAiRequest();
  /** Published in this run of the wizard; a saved draft is never skipped, it may have been edited since. */
  const completed = useRef(new Set<string>());

  const syncable = useMemo(
    () => connections.filter((c) => c.syncable && (c.status === "connected" || c.status === "sandbox")),
    [connections]
  );
  const product = products.find((p) => p.id === productId) ?? (picked?.id === productId ? picked : null);

  const [stock, setStock] = useState<{ productId: string; data: PublishStockDTO } | null>(null);
  const [stockError, setStockError] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const stockSeq = useRef(0);
  async function loadStock(id: string) {
    const seq = ++stockSeq.current;
    setStockError(null);
    try {
      const res = await getPublishStockAction({ productId: id });
      if (seq !== stockSeq.current) return;
      if (res.ok) setStock({ productId: id, data: res.data });
      else setStockError(message(res));
    } catch (err) {
      console.error("[listings] stock for the wizard did not load", err);
      if (seq === stockSeq.current) setStockError(tErrors("noReply"));
    }
  }
  /** Step 2 shows quantities, so every visit reads the stock again. */
  function goToStep(next: number) {
    setStep(next);
    if (next === 2 && productId) void loadStock(productId);
  }
  const productStock = stock?.productId === productId ? stock.data : null;

  const catalogByConnector = useMemo(() => new Map(catalog.map((c) => [c.id, c])), [catalog]);

  function reset() {
    setStep(0);
    setProductId(initialProductId ?? "");
    setSelectedConnections([]);
    setOverrides({});
    setAiDrafts({});
    setError(null);
    setResults([]);
    completed.current.clear();
  }

  function close() {
    reset();
    onOpenChange(false);
  }

  function toggleConnection(id: string) {
    setSelectedConnections((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      if (product) {
        const copy = { ...overrides };
        for (const cid of next) {
          if (!copy[cid]) copy[cid] = emptyOverride(product);
        }
        setOverrides(copy);
      }
      return next;
    });
  }

  function buildAttributes(connection: ConnectionDTO, draft: OverrideDraft): Record<string, string | number | boolean | null> {
    const connectorId = connection.connectorId;
    if (!connectorId) return {};
    const def = CONNECTORS[connectorId];
    const attrs: Record<string, string | number | boolean | null> = {};
    for (const field of def.attributes) {
      const raw = draft.attributes[field.key];
      if (raw !== undefined && raw !== "") {
        if (field.kind === "integer") attrs[field.key] = Number.parseInt(raw, 10);
        else if (field.kind === "boolean") attrs[field.key] = raw === "true";
        else attrs[field.key] = raw;
      }
    }
    if (draft.shippingFee && connectorId === "flipkart") {
      attrs.shippingFeeLocal = draft.shippingFee;
      attrs.shippingFeeZonal = draft.shippingFee;
      attrs.shippingFeeNational = draft.shippingFee;
    }
    return attrs;
  }

  function runPublish(saveOnly: boolean) {
    if (!product) return;
    setError(null);
    setResults([]);
    startTransition(async () => {
      const out: typeof results = [];
      for (const connectionId of selectedConnections) {
        const connection = syncable.find((c) => c.id === connectionId);
        if (!connection) continue;
        // A retry after a partial failure never re-publishes channels that already succeeded.
        // Saving a draft over one of those is refused by the server, and shown as such.
        if (!saveOnly && completed.current.has(`${product.id}:${connectionId}`)) {
          out.push({ connectionId, ok: true, published: true, skipped: true });
          continue;
        }
        const draft = overrides[connectionId] ?? emptyOverride(product);
        try {
          const res = await saveListingDraftAction({
            connectionId,
            productId: product.id,
            externalSku: product.sku,
            title: draft.title || null,
            sellingPrice: draft.sellingPrice || null,
            mrp: draft.mrp || null,
            currency: defaultCurrency,
            bufferStock: draft.bufferStock ? Number(draft.bufferStock) : null,
            maxListingQty: draft.maxListingQty ? Number(draft.maxListingQty) : null,
            attributes: buildAttributes(connection, draft),
          });
          if (!res.ok) {
            out.push({ connectionId, ok: false, error: res.error === "listing_conflict" ? t("wizardAlreadyListed") : message(res) });
            continue;
          }
          if (saveOnly) {
            out.push({ connectionId, ok: true, replaced: res.data.replaced });
            continue;
          }
          const pub = await publishListingAction({ listingId: res.data.listingId, idempotencyKey: idempotencyKey() });
          if (pub.ok) completed.current.add(`${product.id}:${connectionId}`);
          out.push({
            connectionId,
            ok: pub.ok,
            published: pub.ok,
            error: pub.ok ? undefined : message(pub),
          });
        } catch (err) {
          console.error("[listings] no reply while saving or publishing a listing", err);
          out.push({ connectionId, ok: false, error: tErrors("noReply") });
        }
      }
      setResults(out);
      router.refresh();
      // Always show the per-channel results so no failure is hidden; failures offer a way back.
      if (out.length > 0) setStep(4);
      if (!out.every((r) => r.ok)) setError(t("wizardPartialFailure"));
    });
  }

  const steps = [t("wizardStepSku"), t("wizardStepChannels"), t("wizardStepOverrides"), t("wizardStepCompliance"), t("wizardStepDone")];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        // A run in progress would finish into a wizard that was reset.
        else if (!pending || step === 4) close();
      }}
    >
      <DialogContent className="max-h-[90vh] space-y-3 overflow-y-auto p-4 sm:max-w-xl">
        <div className="space-y-1">
          <DialogTitle>{t("wizardTitle")}</DialogTitle>
          <DialogDescription>{t("wizardSubtitle")}</DialogDescription>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("wizardStepOf", { current: step + 1, total: steps.length })} — {steps[step]}
        </p>
        {error ? <Alert variant="destructive">{error}</Alert> : null}

        {step === 0 ? (
          <div className="space-y-3">
            <SkuCombobox
              id="wiz-product"
              purpose="publish"
              label={t("wizardPickSku")}
              onPick={(hit: ProductSearchHit) => {
                setPicked({
                  id: hit.id,
                  sku: hit.sku,
                  name: hit.name,
                  sellingPrice: hit.sellingPrice,
                  currency: hit.currency ?? defaultCurrency,
                  trackExpiry: hit.trackExpiry,
                });
                setProductId(hit.id);
                setOverrides({});
                setSelectedConnections([]);
              }}
            />
            {product ? <p className="font-mono text-sm tabular-nums">{product.sku} — {product.name}</p> : null}
            <Button type="button" className="min-h-11 w-full" disabled={!productId} onClick={() => setStep(1)}>
              {tCommon("continue")}
            </Button>
          </div>
        ) : null}

        {step === 1 && product ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t("wizardChannelsHint")}</p>
            <ul className="max-h-48 space-y-2 overflow-y-auto">
              {syncable.map((c) => (
                <li key={c.id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm">
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={selectedConnections.includes(c.id)}
                      onChange={() => toggleConnection(c.id)}
                    />
                    <ChannelLabel channel={c.channel} region={c.region} connectorId={c.connectorId} />
                    <span className="ml-auto text-xs text-muted-foreground">{c.mode === "sandbox" ? t("modeSandbox") : t("modeLive")}</span>
                  </label>
                </li>
              ))}
            </ul>
            <WizardStepFooter step={step} setStep={goToStep} canNext={selectedConnections.length > 0} />
          </div>
        ) : null}

        {step === 2 && product ? (
          <div className="space-y-4 max-h-[50vh] overflow-y-auto pr-1">
            {selectedConnections.map((cid) => {
              const connection = syncable.find((c) => c.id === cid);
              if (!connection) return null;
              const draft = overrides[cid] ?? emptyOverride(product);
              const marketplace = LISTING_MARKETPLACES.find((m) => m === connection.channel);
              const aiDraft = aiDrafts[cid];
              return (
                <fieldset key={cid} className="space-y-2 rounded-md border p-3">
                  <legend className="px-1 text-sm font-medium">
                    <ChannelLabel channel={connection.channel} region={connection.region} connectorId={connection.connectorId} />
                  </legend>
                  <PublishStock
                    stock={productStock?.connections[cid] ?? null}
                    error={stockError}
                    bufferStock={draft.bufferStock}
                    maxListingQty={draft.maxListingQty}
                    isBundle={productStock?.isBundle ?? false}
                    onRetry={() => void loadStock(productId)}
                    onAddStock={warehouses.length > 0 ? () => setAdjusting(true) : null}
                  />
                  {marketplace && connection.connectorId ? (
                    <ListingOptimizer
                      key={`${product.id}:${cid}`}
                      productId={product.id}
                      marketplace={marketplace}
                      cost={aiListingCost}
                      allowedKeys={CONNECTORS[connection.connectorId].attributes.filter((a) => a.kind !== "boolean").map((a) => a.key)}
                      request={aiRequest}
                      draft={aiDraft?.productId === product.id ? aiDraft : null}
                      onDraft={(d) => setAiDrafts((all) => ({ ...all, [cid]: d }))}
                      onApply={({ title, attributes }) =>
                        setOverrides((o) => {
                          const current = o[cid] ?? emptyOverride(product);
                          return { ...o, [cid]: { ...current, title: title ?? current.title, attributes: { ...current.attributes, ...attributes } } };
                        })
                      }
                    />
                  ) : null}
                  <div className="space-y-1.5">
                    <Label>{t("fieldTitle")}</Label>
                    <Input
                      className="min-h-11"
                      value={draft.title}
                      onChange={(e) => setOverrides((o) => ({ ...o, [cid]: { ...draft, title: e.target.value } }))}
                    />
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label>{t("fieldSellingPrice")}</Label>
                      <Input
                        className="min-h-11 tabular-nums font-mono"
                        inputMode="decimal"
                        value={draft.sellingPrice}
                        onChange={(e) => setOverrides((o) => ({ ...o, [cid]: { ...draft, sellingPrice: e.target.value } }))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label>{t("fieldMrp")}</Label>
                      <Input
                        className="min-h-11 tabular-nums font-mono"
                        inputMode="decimal"
                        value={draft.mrp}
                        onChange={(e) => setOverrides((o) => ({ ...o, [cid]: { ...draft, mrp: e.target.value } }))}
                      />
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label>{t("fieldShippingFee")}</Label>
                      <Input
                        className="min-h-11 tabular-nums font-mono"
                        inputMode="decimal"
                        value={draft.shippingFee}
                        onChange={(e) => setOverrides((o) => ({ ...o, [cid]: { ...draft, shippingFee: e.target.value } }))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`wiz-buffer-${cid}`}>{t("fieldBufferStock")}</Label>
                      <Input
                        id={`wiz-buffer-${cid}`}
                        aria-describedby={`wiz-buffer-hint-${cid}`}
                        className="min-h-11 tabular-nums"
                        type="number"
                        min={0}
                        value={draft.bufferStock}
                        onChange={(e) => setOverrides((o) => ({ ...o, [cid]: { ...draft, bufferStock: e.target.value } }))}
                      />
                      <p id={`wiz-buffer-hint-${cid}`} className="text-xs text-muted-foreground">{t("wizardBufferHint")}</p>
                    </div>
                    <div className="space-y-1.5">
                      <Label>{t("fieldMaxListingQty")}</Label>
                      <Input
                        className="min-h-11 tabular-nums"
                        type="number"
                        min={1}
                        value={draft.maxListingQty}
                        onChange={(e) => setOverrides((o) => ({ ...o, [cid]: { ...draft, maxListingQty: e.target.value } }))}
                      />
                    </div>
                  </div>
                </fieldset>
              );
            })}
            <WizardStepFooter step={step} setStep={setStep} canNext />
          </div>
        ) : null}

        {step === 3 && product ? (
          <div className="space-y-4 max-h-[50vh] overflow-y-auto pr-1">
            {selectedConnections.map((cid) => {
              const connection = syncable.find((c) => c.id === cid);
              const entry = connection?.connectorId ? catalogByConnector.get(connection.connectorId) : null;
              const draft = overrides[cid] ?? emptyOverride(product);
              if (!connection || !entry) return null;
              return (
                <fieldset key={cid} className="space-y-2 rounded-md border p-3">
                  <legend className="px-1 text-sm font-medium">
                    <ChannelLabel channel={connection.channel} region={connection.region} connectorId={connection.connectorId} />
                  </legend>
                  {entry.attributes.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t("wizardNoCompliance")}</p>
                  ) : (
                    entry.attributes.map((field) => (
                      <div key={field.key} className="space-y-1.5">
                        <Label>
                          {field.key}
                          {field.required ? " *" : ""}
                        </Label>
                        <Input
                          className="min-h-11 font-mono text-sm"
                          required={field.required}
                          value={draft.attributes[field.key] ?? ""}
                          onChange={(e) =>
                            setOverrides((o) => ({
                              ...o,
                              [cid]: {
                                ...draft,
                                attributes: { ...draft.attributes, [field.key]: e.target.value },
                              },
                            }))
                          }
                        />
                      </div>
                    ))
                  )}
                </fieldset>
              );
            })}
            <div className="flex flex-col gap-2 pt-2">
              <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => goToStep(2)}>
                {tCommon("back")}
              </Button>
              <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => runPublish(true)}>
                {pending ? <Loader2 className="size-4 animate-spin" /> : null}
                {t("saveDraft")}
              </Button>
              <Button type="button" className="min-h-11" disabled={pending} onClick={() => runPublish(false)}>
                {pending ? <Loader2 className="size-4 animate-spin" /> : null}
                {t("publishListing")}
              </Button>
            </div>
          </div>
        ) : null}

        {step === 4 ? (
          <div className="space-y-3">
            {results.some((r) => r.ok) ? <p className="text-sm">{t(results.some((r) => r.published) ? "wizardDone" : "wizardDraftsDone")}</p> : null}
            <ul className="text-sm">
              {results.map((r) => {
                const c = syncable.find((x) => x.id === r.connectionId);
                return (
                  <li key={r.connectionId} className="flex justify-between gap-2 border-b py-2">
                    {c ? <ChannelLabel channel={c.channel} region={c.region} connectorId={c.connectorId} /> : r.connectionId}
                    <span className={r.ok ? "text-emerald-600" : "text-amber-600"}>{r.ok ? t(r.skipped ? "wizardSkipped" : r.published ? "wizardSuccess" : r.replaced ? "wizardDraftUpdated" : "wizardDraftSaved") : r.error ?? t("wizardFailed")}</span>
                  </li>
                );
              })}
            </ul>
            {results.some((r) => !r.ok) ? (
              <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => setStep(3)}>
                {tCommon("back")}
              </Button>
            ) : null}
            <Button type="button" className="min-h-11 w-full" onClick={close}>
              {tCommon("close")}
            </Button>
          </div>
        ) : null}
        {product ? (
          <StockAdjustSheet
            open={adjusting}
            row={null}
            preset={{ warehouseId: warehouses[0]?.id ?? "", productId: product.id, sku: product.sku, bucket: "available", quantityDelta: "", reason: "", movementType: "receipt", trackExpiry: product.trackExpiry }}
            warehouses={warehouses}
            onAdjusted={() => void loadStock(product.id)}
            onClose={() => setAdjusting(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function WizardStepFooter({ step, setStep, canNext }: { step: number; setStep: (n: number) => void; canNext?: boolean }) {
  const tCommon = useTranslations("common");
  return (
    <div className="flex gap-2 pt-2">
      <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => setStep(step - 1)}>
        {tCommon("back")}
      </Button>
      <Button type="button" className="min-h-11 flex-1" disabled={!canNext} onClick={() => setStep(step + 1)}>
        {tCommon("continue")}
      </Button>
    </div>
  );
}