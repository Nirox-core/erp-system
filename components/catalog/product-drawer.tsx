"use client";

import { Loader2, PackagePlus } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useTransition } from "react";

import {
  createProductAction,
  removeProductImageAction,
  updateProductAction,
  uploadProductImageAction,
  type ProductSearchHit,
} from "@/app/(dashboard)/catalog/actions";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { useActionCall } from "@/components/settings/use-action-call";
import { CostSection, type RecipePart } from "@/components/catalog/cost-section";
import { extraCostPayload, toExtraCostRows } from "@/components/catalog/extra-costs-editor";
import { ItemTypeBadge } from "@/components/catalog/item-type-badge";
import { ErrorForm, FormFieldError, invalidProps, useFormErrors, type FormErrors } from "@/components/forms/use-form-errors";
import { BUNDLE_MAX_COMPONENT_QTY, BUNDLE_MAX_COMPONENTS } from "@/lib/catalog/bundle-limits";
import { isKnownDetail, isTypeLock, useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { CategoryCombobox } from "@/components/catalog/category-combobox";
import { BARCODE_TYPES, type BarcodeType } from "@/lib/catalog/barcode";
import {
  PRODUCT_IMAGE_MAX_BYTES,
  PRODUCT_IMAGE_MAX_COUNT,
  PRODUCT_IMAGE_MIME_TYPES,
  type ProductImageErrorCode,
} from "@/lib/catalog/images";
import { StockingBadges } from "@/components/inventory/batch-badges";
import { ProductBatches } from "@/components/inventory/product-batches";
import { ComboMovementsNote, ProductMovements } from "@/components/inventory/product-movements";
import { StockAdjustSheet } from "@/components/inventory/stock-adjust-sheet";
import type { CatalogMeta, ProductDetailDTO, StockLevelDTO } from "@/lib/catalog/dto";
import { plainAmount } from "@/lib/catalog/cost-preview";
import type { ExtraCostLine } from "@/lib/catalog/cost-math";
import type { ActionFailure } from "@/lib/db/errors";
import { ITEM_KINDS, productCreateSchema, productUpdateSchema, REPLENISHMENT_MODES, SERVICE_TAX_MODES, type ItemKind, type ServiceTaxMode } from "@/lib/catalog/schemas";
import { customUnit, UNITS_OF_MEASURE } from "@/lib/catalog/uom";
import { fromCm, fromKg, toCm, toKg } from "@/lib/catalog/units";
import { formatNumber } from "@/lib/format";
import { taxCodeState, type TaxCodeTable } from "@/lib/tax/rates";
import { cn } from "@/lib/utils";

type DrawerTab = "details" | "inventory" | "channels" | "history";

export function ProductDrawer({
  open,
  mode,
  newIsProduct,
  defaultExtraCosts,
  meta,
  detail,
  canManage,
  canAdjust,
  canViewLedger,
  canViewCost,
  tax,
  justCreated,
  onCreated,
  historySlot,
  channelsSlot,
  variantParentId,
  categories,
  onClose,
}: {
  open: boolean;
  mode: "create" | "edit" | "closed";
  /** Create mode: a Product put together from items instead of an item. */
  newIsProduct: boolean;
  /** Prefill of a new item or Product; null when it could not be read, undefined when it does not apply. */
  defaultExtraCosts: ExtraCostLine[] | null | undefined;
  meta: CatalogMeta;
  detail: ProductDetailDTO | null;
  categories: string[];
  canManage: boolean;
  /** inventory.adjust: shows per-location Adjust on the Inventory tab (first stock for a new SKU). */
  canAdjust: boolean;
  /** inventory.ledger: shows who changed the stock on the Inventory tab (not for sales reps and viewers). */
  canViewLedger: boolean;
  canViewCost: boolean;
  /** The workspace's tax codes and rates; null without a default tax profile. */
  tax: TaxCodeTable | null;
  /** The product was created a moment ago in this drawer: confirm it and offer its first stock. */
  justCreated: "saved" | "images_pending" | null;
  onCreated: (productId: string, outcome: "saved" | "images_pending") => void;
  historySlot: React.ReactNode;
  channelsSlot: React.ReactNode | null;
  variantParentId?: string | null;
  onClose: () => void;
}) {
  const t = useTranslations("catalog");
  const tCommon = useTranslations("common");
  const tOnb = useTranslations("onboarding");
  const tErrors = useTranslations("errors");
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const product = detail?.product;
  const isBundle = product?.isBundle ?? (mode === "create" && newIsProduct);
  const [itemKind, setItemKind] = useState<ItemKind>(product?.itemKind ?? "goods");
  const isService = !isBundle && itemKind === "service";
  const isAssociated = !isBundle && itemKind === "associated";
  // A Product links to the stock of its items.
  const opensOnStock = useSearchParams().get("tab") === "inventory" && mode === "edit";
  const [chosenTab, setTab] = useState<DrawerTab>(opensOnStock ? "inventory" : "details");
  // By the saved type and the one being chosen: services have no stock, and only selling items and Products are listed.
  const tabs: DrawerTab[] = [
    "details",
    ...(product?.itemKind === "service" || isService ? [] : (["inventory"] as const)),
    ...(channelsSlot !== null && product?.itemKind === "goods" && !isService && !isAssociated ? (["channels"] as const) : []),
    "history",
  ];
  const tab = tabs.includes(chosenTab) ? chosenTab : "details";
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const call = useActionCall(setError);
  const [success, setSuccess] = useState<string | null>(
    justCreated === "saved" ? tCommon("saved") : justCreated === "images_pending" ? t("productSavedImagesPending") : null
  );
  /** Created and opening in edit mode: a second Save here would only try to create it again. */
  const [leaving, setLeaving] = useState(false);
  const [displayWeightUnit, setDisplayWeightUnit] = useState<"kg" | "lb">(meta.weightUnit);
  const [displayDimUnit, setDisplayDimUnit] = useState<"cm" | "in">(meta.dimensionUnit);
  const [parts, setParts] = useState<RecipePart[]>(
    detail?.bundleItems.map((b) => ({ componentProductId: b.componentProductId, sku: b.sku, name: b.name, itemKind: b.itemKind, quantity: plainAmount(b.quantity), costPrice: b.costPrice ?? null })) ?? []
  );
  /** Sent only after a change here, so a save never puts back a recipe that an import replaced meanwhile. */
  const [partsChanged, setPartsChanged] = useState(false);
  const costVisible = canViewCost && (product ? product.costVisible : true);
  const [purchaseCost, setPurchaseCost] = useState(product?.costVisible ? plainAmount(product.purchaseCost) : "");
  const [extras, setExtras] = useState(() => toExtraCostRows(product ? (product.costVisible ? product.extraCosts : []) : (defaultExtraCosts ?? [])));
  const [sellingPrice, setSellingPrice] = useState(product?.sellingPrice ?? "");
  const [isTransport, setIsTransport] = useState(product?.isTransportService ?? false);
  const [serviceTaxMode, setServiceTaxMode] = useState<ServiceTaxMode>(product?.serviceTaxMode ?? "standard");
  const [variantAttrs, setVariantAttrs] = useState<{ key: string; value: string }[]>(
    Object.entries(detail?.product.variantAttributes ?? {}).map(([key, value]) => ({ key, value }))
  );
  const tBatches = useTranslations("batches");
  const form = useFormErrors({
    groupKey: "product",
    labels: {
      sku: t("fieldSku"),
      uom: t("fieldUom"),
      name: t("fieldName"),
      description: t("fieldDescription"),
      brand: t("fieldBrand"),
      category: t("fieldCategory"),
      barcode: t("fieldBarcode"),
      barcodeType: t("fieldBarcodeType"),
      purchaseCost: t("fieldPurchaseCost"),
      itemKind: t("fieldItemKind"),
      isTransportService: t("fieldTransportService"),
      serviceTaxMode: t("fieldServiceTaxMode"),
      extraCosts: t("fieldExtraCosts"),
      "extraCosts.*.label": t("fieldExtraCostLabel"),
      "extraCosts.*.basis": t("fieldExtraCostBasis"),
      "extraCosts.*.value": t("fieldExtraCostValue"),
      mrp: t("fieldMrp"),
      sellingPrice: t("fieldSell"),
      weight: t("fieldWeight", { unit: displayWeightUnit }),
      length: t("fieldLength", { unit: displayDimUnit }),
      width: t("fieldWidth", { unit: displayDimUnit }),
      height: t("fieldHeight", { unit: displayDimUnit }),
      hsnSac: t("fieldHsnSac"),
      taxCode: t("fieldTaxCode"),
      bundleItems: t("bundleComponents"),
      "bundleItems.*.componentProductId": t("bundleComponent"),
      "bundleItems.*.quantity": t("bundleQuantity"),
      variantOf: t("addVariant"),
      variantAttributes: t("variantAttributes"),
      trackInventory: t("fieldTrackInventory"),
      trackExpiry: tBatches("fieldTrackExpiry"),
      expiryWarningDays: tBatches("fieldWarningDays"),
      replenishmentMode: tBatches("fieldReplenishment"),
      reorderPoint: t("fieldReorderPoint"),
    },
    sentence: (field, code) => {
      if (field === "taxCode") return t("taxCodeRejected");
      if (field === "expiryWarningDays" && code !== "required") return tBatches("warningDaysRange");
      if (field === "itemKind" && isTypeLock(code)) return tErrors(`itemTypeLocked.${code}`);
      if ((field === "itemKind" || field === "bundleItems") && isKnownDetail(code)) return tErrors(`detail.${code}`);
      return null;
    },
  });
  const [trackInventory, setTrackInventory] = useState(product && product.itemKind !== "service" ? product.trackInventory : true);
  const [trackExpiry, setTrackExpiry] = useState(detail?.product.trackExpiry ?? false);
  const [adjustRow, setAdjustRow] = useState<StockLevelDTO | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  type QueuedImage = { localId: string; file: File; previewUrl: string; errorCode?: ProductImageErrorCode };
  const [queuedImages, setQueuedImages] = useState<QueuedImage[]>([]);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [localCategories, setLocalCategories] = useState(categories);

  useEffect(() => {
    setLocalCategories(categories);
  }, [categories]);

  const revokeQueued = useCallback((items: QueuedImage[]) => {
    for (const item of items) URL.revokeObjectURL(item.previewUrl);
  }, []);

  // The cleanup must see the latest queue, not the empty one captured on first render.
  const queuedRef = useRef(queuedImages);
  useEffect(() => {
    queuedRef.current = queuedImages;
  }, [queuedImages]);
  useEffect(() => {
    return () => revokeQueued(queuedRef.current);
  }, [revokeQueued]);

  useEffect(() => {
    if (!open) {
      revokeQueued(queuedImages);
      setQueuedImages([]);
      setUploadProgress(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset when drawer closes
  }, [open]);

  const existingImageCount = detail?.images?.length ?? 0;
  const remainingSlots = Math.max(0, PRODUCT_IMAGE_MAX_COUNT - existingImageCount - queuedImages.length);

  function imageErrorMessage(code: ProductImageErrorCode): string {
    if (code === "limit_reached") return t("imageErrors.limit_reached", { max: PRODUCT_IMAGE_MAX_COUNT });
    return t(`imageErrors.${code}`);
  }

  function validateImageFile(file: File): ProductImageErrorCode | null {
    if (!PRODUCT_IMAGE_MIME_TYPES.includes(file.type as (typeof PRODUCT_IMAGE_MIME_TYPES)[number])) {
      return "unsupported_type";
    }
    if (file.size > PRODUCT_IMAGE_MAX_BYTES) return "too_large";
    return null;
  }

  function queueFiles(files: FileList | File[]) {
    if (!canManage) return;
    const list = Array.from(files);
    const next: QueuedImage[] = [];
    let slots = remainingSlots;
    for (const file of list) {
      if (slots <= 0) break;
      const code = validateImageFile(file);
      if (code === "limit_reached" || (existingImageCount + queuedImages.length + next.length >= PRODUCT_IMAGE_MAX_COUNT)) {
        setError(imageErrorMessage("limit_reached"));
        break;
      }
      if (code) {
        setError(imageErrorMessage(code));
        continue;
      }
      next.push({ localId: crypto.randomUUID(), file, previewUrl: URL.createObjectURL(file) });
      slots -= 1;
    }
    if (next.length) setQueuedImages((prev) => [...prev, ...next]);
    if (fileRef.current) fileRef.current.value = "";
  }

  function removeQueued(localId: string) {
    setQueuedImages((prev) => {
      const target = prev.find((i) => i.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((i) => i.localId !== localId);
    });
  }

  async function uploadQueuedForProduct(productId: string, queue: QueuedImage[]): Promise<boolean> {
    if (!queue.length) return true;
    let index = 0;
    for (const item of queue) {
      index += 1;
      setUploadProgress(t("uploadingImage", { current: index, total: queue.length }));
      setQueuedImages((prev) => prev.map((q) => (q.localId === item.localId ? { ...q, errorCode: undefined } : q)));
      const fd = new FormData();
      fd.set("productId", productId);
      fd.set("image", item.file);
      try {
        const res = await uploadProductImageAction(fd);
        if (!res.ok) {
          const code = (res.fieldErrors?.image?.[0] ?? "required") as ProductImageErrorCode;
          setQueuedImages((prev) => prev.map((q) => (q.localId === item.localId ? { ...q, errorCode: code } : q)));
          setError(imageErrorMessage(code));
          return false;
        }
        URL.revokeObjectURL(item.previewUrl);
        setQueuedImages((prev) => prev.filter((q) => q.localId !== item.localId));
      } catch (err) {
        console.error("[catalog] image upload failed", err);
        setError(tErrors("unexpected"));
        return false;
      }
    }
    setUploadProgress(null);
    return true;
  }

  const canTrackExpiry = trackInventory && !isBundle && !isService;
  const holdsStock = (detail?.stockByWarehouse ?? []).some((row) =>
    [row.available, row.expired, row.reserved, row.damaged, row.inTransit].some((q) => Number(q) !== 0)
  );
  const [refusedLock, setExpiryLocked] = useState(false);
  const expiryLocked = holdsStock || refusedLock;

  // Save is in a sticky footer and the message at the top of the scrolled panel: a refusal must be seen.
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: "center" });
  }, [error]);

  // The version the form was filled from, not the refreshed prop: the form keeps unsaved text while the
  // page re-reads data, so a newer version must be refused as stale instead of overwritten.
  const loadedUpdatedAt = useRef(product?.updatedAt ?? "");

  const storedTax = taxCodeState(product?.taxCode ?? null, tax);
  const [taxCode, setTaxCode] = useState(storedTax.kind === "none" ? "" : storedTax.code);
  /** An old code without a rate (or any code where codes are not used) is not in the list: offer it as it is. */
  const extraTaxCode = storedTax.kind === "unknown" || storedTax.kind === "plain" ? storedTax.code : null;
  const keepsUnknownTax = storedTax.kind === "unknown" && taxCode === storedTax.code;

  const weightDisplay = useMemo(() => {
    if (!product?.weightKg) return "";
    return fromKg(product.weightKg, displayWeightUnit);
  }, [product?.weightKg, displayWeightUnit]);

  const dim = (v: string | null | undefined) => (v ? fromCm(v, displayDimUnit) : "");

  /** Convert what the user already typed so a toggle never relabels a number in the wrong unit. */
  function convertField(id: string, convert: (v: string) => string) {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el || el.value.trim() === "") return;
    try {
      el.value = convert(el.value.trim());
    } catch {
      el.value = ""; // unparsable text cannot be converted safely; make the user re-enter it
    }
  }

  function toggleUnits() {
    const nextWeight = displayWeightUnit === "kg" ? "lb" : "kg";
    const nextDim = displayDimUnit === "cm" ? "in" : "cm";
    convertField("pf-weight", (v) => fromKg(toKg(v, displayWeightUnit), nextWeight));
    for (const id of ["pf-length", "pf-width", "pf-height"]) {
      convertField(id, (v) => fromCm(toCm(v, displayDimUnit), nextDim));
    }
    setDisplayWeightUnit((u) => (u === "kg" ? "lb" : "kg"));
    setDisplayDimUnit((u) => (u === "cm" ? "in" : "cm"));
  }

  async function saveEdits(input: Parameters<typeof updateProductAction>[0]) {
    const result = await updateProductAction(input);
    if (result.ok) loadedUpdatedAt.current = result.data.updatedAt;
    return result;
  }

  /** A refused type or recipe says so at that field, not only on top of the form. */
  function placeRefusal(failure: ActionFailure): ActionFailure {
    if (failure.fieldErrors || !failure.detail) return failure;
    if (failure.error === "item_type_locked" && isTypeLock(failure.detail)) return { ...failure, fieldErrors: { itemKind: [failure.detail] } };
    if (failure.error === "item_type_not_allowed" && isKnownDetail(failure.detail)) return { ...failure, fieldErrors: { [isBundle ? "bundleItems" : "itemKind"]: [failure.detail] } };
    return failure;
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canManage) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setSuccess(null);

    const barcodeTypeRaw = String(fd.get("barcodeType") ?? "");
    const barcodeType =
      barcodeTypeRaw && (BARCODE_TYPES as readonly string[]).includes(barcodeTypeRaw)
        ? (barcodeTypeRaw as BarcodeType)
        : null;

    const payload = {
      sku: String(fd.get("sku") ?? ""),
      name: String(fd.get("name") ?? ""),
      description: String(fd.get("description") ?? "") || null,
      brand: String(fd.get("brand") ?? "") || null,
      category: String(fd.get("category") ?? "") || null,
      barcode: String(fd.get("barcode") ?? "") || null,
      barcodeType,
      uom: String(fd.get("uom") ?? "ea"),
      // Always sent for items: leaving it out would clear the saved price. A Product's cost comes from its items.
      ...(costVisible ? { purchaseCost: isBundle ? undefined : purchaseCost.trim() || null, extraCosts: extraCostPayload(extras) } : {}),
      // What the chosen type does not show keeps its saved value.
      mrp: isAssociated ? (product?.mrp ?? null) : String(fd.get("mrp") ?? "") || null,
      sellingPrice: isAssociated ? (product?.sellingPrice ?? null) : sellingPrice.trim() || null,
      ...(isService
        ? { weight: product?.weightKg ?? null, weightUnit: "kg" as const, length: product?.lengthCm ?? null, width: product?.widthCm ?? null, height: product?.heightCm ?? null, dimensionUnit: "cm" as const }
        : {
            weight: String(fd.get("weight") ?? "") || null,
            weightUnit: displayWeightUnit,
            length: String(fd.get("length") ?? "") || null,
            width: String(fd.get("width") ?? "") || null,
            height: String(fd.get("height") ?? "") || null,
            dimensionUnit: displayDimUnit,
          }),
      hsnSac: String(fd.get("hsnSac") ?? "") || null,
      taxCode: taxCode || null,
      // Not shown (sales use the workspace's default profile); the stored value is kept.
      taxProfileId: product?.taxProfileId ?? null,
      reorderPoint: isService ? (product?.reorderPoint ?? 0) : String(fd.get("reorderPoint") ?? ""),
      variantOf: product ? product.variantOf : (variantParentId ?? null),
      // Typed before switching a new item to a type that has none: not shown, so not saved.
      variantAttributes: mode === "create" && !showAttributes ? {} : Object.fromEntries(
        variantAttrs.filter((row) => row.key.trim() && row.value.trim()).map((row) => [row.key.trim(), row.value.trim()])
      ),
      trackInventory: trackInventory && !isBundle && !isService,
      trackExpiry: canTrackExpiry && trackExpiry,
      // Not shown while expiry tracking is off: the saved value is kept (a new product gets the default).
      expiryWarningDays: canTrackExpiry && trackExpiry ? String(fd.get("expiryWarningDays") ?? "").trim() : undefined,
      replenishmentMode: isBundle || isService ? undefined : (String(fd.get("replenishmentMode") ?? "keep_in_stock") as (typeof REPLENISHMENT_MODES)[number]),
      ...(isBundle ? {} : { itemKind, isTransportService: isService && isTransport, serviceTaxMode: isService ? serviceTaxMode : ("standard" as const) }),
    };
    const recipe = parts.map(({ componentProductId, quantity }) => ({ componentProductId, quantity }));

    const update =
      mode === "edit" && product
        ? { ...payload, ...(isBundle && partsChanged ? { bundleItems: recipe } : {}), productId: product.id, expectedUpdatedAt: loadedUpdatedAt.current }
        : null;
    const create = { ...payload, isBundle, bundleItems: isBundle ? recipe : [] };
    if (!form.validate(update ? productUpdateSchema : productCreateSchema, update ?? create)) return;
    if (isBundle && (partsChanged || !update) && parts.every((p) => p.itemKind === "associated")) return form.show({ bundleItems: "selling_item_required" });

    startTransition(async () => {
      const pendingImages = [...queuedImages];
      // No answer (connection lost): the message shows and everything typed stays.
      const result = await call<Awaited<ReturnType<typeof createProductAction>> | Awaited<ReturnType<typeof saveEdits>>>(async () =>
        update ? saveEdits(update) : mode === "create" ? createProductAction(create) : { ok: false as const, error: "not_found" as const }
      );
      if (!result) return;

      if (result.ok) {
        if (mode === "create" && "data" in result && result.data?.productId) {
          const productId = result.data.productId;
          setLeaving(true);
          const uploadsOk = await uploadQueuedForProduct(productId, pendingImages);
          form.saved();
          onCreated(productId, uploadsOk ? "saved" : "images_pending");
          return;
        }
        setPartsChanged(false);
        if (mode === "edit" && product && pendingImages.length > 0) {
          const uploadsOk = await uploadQueuedForProduct(product.id, pendingImages);
          router.refresh();
          if (!uploadsOk) {
            setSuccess(t("productSavedImagesPending"));
            return;
          }
        }
        form.saved();
        router.refresh();
        return;
      }
      // The database refuses the switch while there is stock: say so next to the switch as well.
      if (result.error === "expiry_tracking_locked") setExpiryLocked(true);
      setError(form.fail(placeRefusal(result)));
    });
  }

  function retryQueuedUpload(localId: string) {
    if (!product) return;
    const item = queuedImages.find((q) => q.localId === localId);
    if (!item) return;
    setError(null);
    startTransition(async () => {
      const ok = await uploadQueuedForProduct(product.id, [item]);
      if (ok) router.refresh();
    });
  }

  function onRemoveImage(imageId: string) {
    if (!product) return;
    setError(null);
    startTransition(async () => {
      const res = await removeProductImageAction({ productId: product.id, imageId });
      if (!res.ok) setError(message(res));
      else router.refresh();
    });
  }

  const showAttributes = !isBundle && ((itemKind === "goods" && mode === "create") || Boolean(product?.variantOf));
  const canAddVariant = mode === "edit" && canManage && itemKind === "goods" && !isBundle && product?.itemKind === "goods" && !product.variantOf;
  const showVariants = showAttributes || canAddVariant || (detail?.variants.length ?? 0) > 0;
  const savedUnit = customUnit(product?.uom);
  const readOnly = !canManage || mode === "closed";

  const showExpired = product !== undefined && !product.isBundle && (product.trackExpiry || Number(product.stock.expired) > 0);
  /** Changes with any balance, so the lists below the stock table reload after an adjustment. */
  const stockVersion = JSON.stringify(detail?.stockByWarehouse.map((r) => [r.available, r.expired, r.reserved, r.damaged, r.inTransit]));
  const canAdjustHere = canAdjust && Boolean(product) && !product?.isBundle && product?.trackInventory === true;

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle className="font-mono tabular-nums">
            {mode === "create" ? t(isBundle ? "newProduct" : "newItem") : product?.sku ?? t("product")}
          </SheetTitle>
          <SheetDescription>
            {mode === "create" ? t(isBundle ? "createProductHint" : "createItemHint") : product?.name}
          </SheetDescription>
          {product ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <ItemTypeBadge itemKind={product.itemKind} isBundle={product.isBundle} />
              {!product.isBundle && product.itemKind !== "service" ? <StockingBadges product={product} /> : null}
            </div>
          ) : null}
        </SheetHeader>

        {/* A new product has only its details: stock, channels and history start after it is saved. */}
        {mode === "edit" ? (
          <div className="flex shrink-0 gap-1 border-b px-4 py-2" role="tablist" aria-label={t("productTabs")}>
            {tabs.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`pd-tab-${id}`}
                aria-controls="pd-panel"
                aria-selected={tab === id}
                className={cn(
                  "min-h-11 flex-1 cursor-pointer rounded-md border px-2 text-sm font-medium",
                  tab === id ? "border-border bg-muted" : "border-transparent text-muted-foreground"
                )}
                onClick={() => setTab(id)}
              >
                {t(`tab_${id}`)}
              </button>
            ))}
          </div>
        ) : null}

        <div
          className="min-h-0 flex-1 overflow-y-auto px-6 py-4"
          {...(mode === "edit" ? { id: "pd-panel", role: "tabpanel", "aria-labelledby": `pd-tab-${tab}` } : {})}
        >
          {error ? (
            <div ref={errorRef}>
              <Alert variant="destructive" className="mb-3">{error}</Alert>
            </div>
          ) : null}
          {success ? (
            <Alert variant="success" className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <span>{success}</span>
              {justCreated && canAdjustHere && tab !== "inventory" ? (
                <Button type="button" className="min-h-11 cursor-pointer" onClick={() => setTab("inventory")}>
                  <PackagePlus className="size-4" aria-hidden="true" />
                  {t("addStock")}
                </Button>
              ) : null}
            </Alert>
          ) : null}

          {/* Hidden, not unmounted, on the other tabs, so typed but unsaved edits are kept. */}
          <div hidden={tab !== "details"}>
            <ErrorForm form={form} onSubmit={onSubmit} className="space-y-4">
              <fieldset disabled={readOnly || pending || leaving} className="min-w-0 space-y-4">
                {!isBundle && !variantParentId ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-item-kind">{t("fieldItemKind")}</Label>
                    <NativeSelect
                      id="pf-item-kind"
                      data-field="itemKind"
                      value={itemKind}
                      className="min-h-11"
                      aria-describedby="pf-item-kind-hint"
                      onChange={(e) => {
                        setItemKind(ITEM_KINDS.find((k) => k === e.target.value) ?? "goods");
                        // What was wrong may be hidden now, or right for the new type.
                        form.clear();
                      }}
                    >
                      {ITEM_KINDS.map((kind) => (
                        <option key={kind} value={kind}>{t(`itemType.${kind}`)}</option>
                      ))}
                    </NativeSelect>
                    <p id="pf-item-kind-hint" className="text-xs text-muted-foreground">{t(`itemTypeHint.${itemKind}`)}</p>
                  </div>
                ) : null}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-sku">{t("fieldSku")}</Label>
                    <Input
                      id="pf-sku"
                      name="sku"
                      required
                      defaultValue={product?.sku}
                      className="min-h-11 font-mono tabular-nums"
                      autoComplete="off"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-uom">{t("fieldUom")}</Label>
                    <NativeSelect id="pf-uom" name="uom" defaultValue={product?.uom ?? "ea"} className="min-h-11">
                      {savedUnit !== null ? <option value={savedUnit}>{savedUnit}</option> : null}
                      {UNITS_OF_MEASURE.map((unit) => (
                        <option key={unit} value={unit}>
                          {t(`uom.${unit}`)}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pf-name">{t("fieldName")}</Label>
                  <Input id="pf-name" name="name" required defaultValue={product?.name} className="min-h-11" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pf-desc">{t("fieldDescription")}</Label>
                  <Textarea id="pf-desc" name="description" rows={3} defaultValue={product?.description ?? ""} />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-brand">{t("fieldBrand")}</Label>
                    <Input id="pf-brand" name="brand" defaultValue={product?.brand ?? ""} className="min-h-11" />
                  </div>
                  <CategoryCombobox
                    id="pf-category"
                    label={t("fieldCategory")}
                    name="category"
                    defaultValue={product?.category}
                    options={localCategories}
                    disabled={readOnly}
                    fieldErrors={form.messages("category")}
                    onValueChange={() => form.clear("category")}
                    onCreated={(normalized) => {
                      setLocalCategories((prev) =>
                        prev.some((c) => c.toLowerCase() === normalized.toLowerCase())
                          ? prev
                          : [...prev, normalized].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "accent" }))
                      );
                      router.refresh();
                    }}
                  />
                </div>

                <FormSection label={t("sectionBarcode")} />
                <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-barcode">{t("fieldBarcode")}</Label>
                    <Input
                      id="pf-barcode"
                      name="barcode"
                      defaultValue={product?.barcode ?? ""}
                      className="min-h-11 font-mono tabular-nums"
                      inputMode="numeric"
                      autoComplete="off"
                      data-1p-ignore
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-barcode-type">{t("fieldBarcodeType")}</Label>
                    <NativeSelect id="pf-barcode-type" name="barcodeType" defaultValue={product?.barcodeType ?? ""} className="min-h-11">
                      <option value="">{tCommon("optional")}</option>
                      {BARCODE_TYPES.map((bt) => (
                        <option key={bt} value={bt}>
                          {bt}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t("barcodeScannerHint")}</p>

                {isBundle ? (
                  <>
                    <FormSection label={t("bundleComponents")} />
                    <RecipeEditor
                      parts={parts}
                      productId={product?.id ?? null}
                      onChange={(next) => {
                        setParts(next);
                        setPartsChanged(true);
                      }}
                      form={form}
                    />
                  </>
                ) : null}

                {isAssociated && !costVisible ? null : <FormSection label={t(isAssociated ? "sectionCost" : "sectionPricing")} />}
                <div hidden={isAssociated}>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="pf-sell">{t("fieldSell")}</Label>
                      <Input
                        id="pf-sell"
                        name="sellingPrice"
                        inputMode="decimal"
                        autoComplete="off"
                        value={sellingPrice}
                        onChange={(e) => setSellingPrice(e.target.value)}
                        className="min-h-11 tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="pf-mrp">{t("fieldMrp")}</Label>
                      <Input id="pf-mrp" name="mrp" inputMode="decimal" autoComplete="off" defaultValue={product?.mrp ?? ""} className="min-h-11 tabular-nums" />
                    </div>
                  </div>
                </div>
                {costVisible ? (
                  <CostSection
                    form={form}
                    currency={meta.currency}
                    isBundle={isBundle}
                    isService={isService}
                    purchaseCost={purchaseCost}
                    onPurchaseCost={setPurchaseCost}
                    parts={parts}
                    extras={extras}
                    onExtras={setExtras}
                    sellingPrice={isAssociated ? null : sellingPrice}
                    defaultsMissing={mode === "create" && defaultExtraCosts === null}
                  />
                ) : null}

                {/* Hidden, not unmounted, so trying another type does not lose what was typed. */}
                <div hidden={isService}>
                  <div className="space-y-4">
                    <FormSection label={t("sectionDimensions")} />
                    <CardRow>
                      <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" onClick={toggleUnits}>
                        {displayWeightUnit === "kg" ? tOnb("unitsMetric") : t("unitsImperial")}
                      </Button>
                    </CardRow>
                    <div className="grid gap-3 sm:grid-cols-4">
                      <DimField id="pf-weight" name="weight" label={t("fieldWeight", { unit: displayWeightUnit })} defaultValue={weightDisplay} />
                      <DimField id="pf-length" name="length" label={t("fieldLength", { unit: displayDimUnit })} defaultValue={dim(product?.lengthCm)} />
                      <DimField id="pf-width" name="width" label={t("fieldWidth", { unit: displayDimUnit })} defaultValue={dim(product?.widthCm)} />
                      <DimField id="pf-height" name="height" label={t("fieldHeight", { unit: displayDimUnit })} defaultValue={dim(product?.heightCm)} />
                    </div>
                  </div>
                </div>

                <FormSection label={t("sectionTax")} />
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-hsn">{t("fieldHsnSac")}</Label>
                    <Input id="pf-hsn" name="hsnSac" defaultValue={product?.hsnSac ?? ""} className="min-h-11 font-mono tabular-nums" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pf-tax-code">{t("fieldTaxCode")}</Label>
                    <NativeSelect
                      id="pf-tax-code"
                      data-field="taxCode"
                      value={taxCode}
                      onChange={(e) => setTaxCode(e.target.value)}
                      className="min-h-11 tabular-nums"
                      aria-describedby={keepsUnknownTax ? "pf-tax-code-warning" : undefined}
                    >
                      <option value="">
                        {tax?.defaultRate ? t("taxCodeNone", { rate: tax.defaultRate }) : t("taxCodeNoneNoRate")}
                      </option>
                      {extraTaxCode !== null ? (
                        <option value={extraTaxCode}>
                          {storedTax.kind === "unknown" ? t("taxCodeUnknownOption", { code: extraTaxCode }) : extraTaxCode}
                        </option>
                      ) : null}
                      {(tax?.usesCodes ? tax.codes : []).map((c) => (
                        <option key={c.code} value={c.code}>
                          {t("taxCodeOption", { code: c.code, rate: c.rate })}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                  {keepsUnknownTax ? (
                    <p
                      id="pf-tax-code-warning"
                      className="rounded-md border border-amber-600/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 sm:col-span-2"
                    >
                      {tax?.defaultRate
                        ? t("taxCodeUnknownWarning", { code: taxCode, rate: tax.defaultRate })
                        : t("taxCodeUnknownWarningNoRate", { code: taxCode })}
                    </p>
                  ) : null}
                </div>

                {isService ? (
                  <div className="space-y-3 rounded-md border p-3">
                    <h4 className="text-sm font-medium">{t("sectionService")}</h4>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4"
                        data-field="isTransportService"
                        checked={isTransport}
                        onChange={(e) => setIsTransport(e.target.checked)}
                        {...invalidProps(form, "isTransportService", "pf-transport-error")}
                      />
                      {t("fieldTransportService")}
                    </label>
                    <FormFieldError form={form} name="isTransportService" id="pf-transport-error" />
                    <div className="space-y-1.5">
                      <Label htmlFor="pf-service-tax">{t("fieldServiceTaxMode")}</Label>
                      <NativeSelect
                        id="pf-service-tax"
                        data-field="serviceTaxMode"
                        value={serviceTaxMode}
                        className="min-h-11"
                        aria-describedby="pf-service-tax-hint"
                        onChange={(e) => setServiceTaxMode(SERVICE_TAX_MODES.find((m) => m === e.target.value) ?? "standard")}
                      >
                        {SERVICE_TAX_MODES.map((m) => (
                          <option key={m} value={m}>{t(`serviceTaxMode.${m}`)}</option>
                        ))}
                      </NativeSelect>
                      <p id="pf-service-tax-hint" className="text-xs text-muted-foreground">{t("serviceTaxModeHint")}</p>
                    </div>
                  </div>
                ) : null}

                {showVariants ? <FormSection label={t("sectionVariants")} /> : null}
                {showAttributes ? (
                  <>
                    <VariantAttributes
                      rows={variantAttrs}
                      onChange={(rows) => {
                        setVariantAttrs(rows);
                        form.clear("variantAttributes");
                      }}
                    />
                    <FormFieldError form={form} name="variantAttributes" />
                  </>
                ) : null}
                {detail && detail.variants.length > 0 ? (
                  <ul className="divide-y rounded-md border text-sm">
                    {detail.variants.map((v) => (
                      <li key={v.id} className="flex items-center justify-between gap-2 px-3 py-2 tabular-nums">
                        <span className="font-mono">{v.sku}</span>
                        <span>{formatNumber(v.available, locale)}</span>
                        <Button type="button" variant="outline" className="min-h-11" onClick={() => router.push(`/catalog?productId=${v.id}`)}>
                          {t("openProduct")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {canAddVariant ? (
                  <Button type="button" variant="outline" className="min-h-11" onClick={() => router.push(`/catalog?section=items&new=1&variantOf=${product?.id}`)}>
                    {t("addVariant")}
                  </Button>
                ) : null}

                <div hidden={isService}>
                  <div className="space-y-4">
                    {isBundle ? null : (
                      <div className="space-y-1">
                        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                          <input
                            data-field="trackInventory"
                            type="checkbox"
                            checked={trackInventory}
                            onChange={(e) => setTrackInventory(e.target.checked)}
                            aria-describedby={isAssociated ? "pf-count-hint" : undefined}
                            className="size-4"
                          />
                          {t(isAssociated ? "fieldCountStock" : "fieldTrackInventory")}
                        </label>
                        {isAssociated ? <p id="pf-count-hint" className="text-xs text-muted-foreground">{t("countStockHint")}</p> : null}
                      </div>
                    )}

                    <div className="space-y-3 rounded-md border p-3">
                      <h4 className="text-sm font-medium">{tBatches("settingsTitle")}</h4>
                      {isBundle ? (
                        <p className="text-xs text-muted-foreground">{tBatches("bundleHint")}</p>
                      ) : (
                        <>
                          <div className="space-y-1">
                            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                className="size-4"
                                checked={trackExpiry && trackInventory}
                                disabled={!trackInventory || expiryLocked}
                                onChange={(e) => setTrackExpiry(e.target.checked)}
                                data-field="trackExpiry"
                                {...invalidProps(form, "trackExpiry", "pf-expiry-error", "pf-expiry-hint")}
                              />
                              {tBatches("fieldTrackExpiry")}
                            </label>
                            <p id="pf-expiry-hint" className="text-xs text-muted-foreground">
                              {tBatches(!trackInventory ? "trackExpiryNeedsStock" : expiryLocked ? "trackExpiryLocked" : "trackExpiryHint")}
                            </p>
                            <FormFieldError form={form} name="trackExpiry" id="pf-expiry-error" />
                          </div>
                          {canTrackExpiry && trackExpiry ? (
                            <div className="space-y-1.5">
                              <Label htmlFor="pf-expiry-days">{tBatches("fieldWarningDays")}</Label>
                              <Input
                                id="pf-expiry-days"
                                name="expiryWarningDays"
                                type="number"
                                min={1}
                                max={365}
                                step={1}
                                defaultValue={product?.expiryWarningDays ?? 30}
                                className="min-h-11 tabular-nums"
                                aria-describedby="pf-days-hint"
                              />
                              <p id="pf-days-hint" className="text-xs text-muted-foreground">{tBatches("warningDaysHint")}</p>
                            </div>
                          ) : null}
                          <div className="space-y-1.5">
                            <Label htmlFor="pf-replenish">{tBatches("fieldReplenishment")}</Label>
                            <NativeSelect id="pf-replenish" name="replenishmentMode" defaultValue={product?.replenishmentMode ?? "keep_in_stock"} className="min-h-11" aria-describedby="pf-replenish-hint">
                              {REPLENISHMENT_MODES.map((m) => (
                                <option key={m} value={m}>{tBatches(`mode.${m}`)}</option>
                              ))}
                            </NativeSelect>
                            <p id="pf-replenish-hint" className="text-xs text-muted-foreground">{tBatches("replenishmentHint")}</p>
                          </div>
                        </>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="pf-reorder">{t("fieldReorderPoint")}</Label>
                      <Input
                        id="pf-reorder"
                        name="reorderPoint"
                        inputMode="numeric"
                        autoComplete="off"
                        defaultValue={product?.reorderPoint ?? 0}
                        className="min-h-11 tabular-nums"
                      />
                    </div>
                  </div>
                </div>

                {(mode === "create" || (product && detail?.images)) && canManage ? (
                  <>
                    <FormSection label={t("sectionImages")} />
                    {product && detail?.images ? (
                      <div className="flex flex-wrap gap-2">
                        {detail.images.map((img) => (
                          <div key={img.id} className="relative size-20 overflow-hidden rounded-md border">
                            {img.url ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={img.url} alt="" className="size-full object-cover" />
                            ) : (
                              <span className="flex size-full items-center justify-center text-[10px] text-muted-foreground">?</span>
                            )}
                            <button
                              type="button"
                              className="absolute inset-x-0 bottom-0 min-h-8 cursor-pointer bg-background/90 text-xs"
                              onClick={() => onRemoveImage(img.id)}
                            >
                              {tCommon("remove")}
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {queuedImages.length > 0 ? (
                      <div className="flex flex-wrap gap-2">
                        {queuedImages.map((item) => (
                          <div
                            key={item.localId}
                            className="relative size-20 overflow-hidden rounded-md border border-dashed"
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={item.previewUrl} alt="" className="size-full object-cover" />
                            {item.errorCode ? (
                              <p className="absolute inset-0 flex items-end bg-background/80 p-1 text-[10px] text-destructive">
                                {imageErrorMessage(item.errorCode)}
                              </p>
                            ) : null}
                            <ImageThumbActions
                              onRemove={() => removeQueued(item.localId)}
                              onRetry={item.errorCode && product ? () => retryQueuedUpload(item.localId) : undefined}
                              removeLabel={tCommon("remove")}
                              retryLabel={t("retryImage")}
                            />
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t("imageSlots", {
                        used: existingImageCount + queuedImages.length,
                        max: PRODUCT_IMAGE_MAX_COUNT,
                      })}
                    </p>
                    {uploadProgress ? <p className="text-sm text-muted-foreground">{uploadProgress}</p> : null}
                    <div className="flex flex-wrap items-end gap-2">
                      <Input
                        ref={fileRef}
                        type="file"
                        multiple
                        accept="image/jpeg,image/png,image/webp"
                        className="min-h-11 max-w-xs"
                        disabled={remainingSlots <= 0 || pending}
                        aria-label={t("pickImages")}
                        onChange={(e) => {
                          const picked = e.target.files;
                          if (picked?.length) queueFiles(picked);
                        }}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">{t("imageMultiHint")}</p>
                  </>
                ) : null}
              </fieldset>

              {canManage ? (
                <div className="sticky -bottom-4 -mx-6 flex justify-end gap-2 border-t bg-background px-6 py-3">
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={onClose}>
                    {tCommon("cancel")}
                  </Button>
                  <Button type="submit" className="min-h-11 cursor-pointer" disabled={pending || leaving}>
                    {pending || leaving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                    {pending || leaving ? tCommon("saving") : tCommon("save")}
                  </Button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">{t("readOnlyProduct")}</p>
              )}
            </ErrorForm>
          </div>

          {tab === "inventory" && product ? (
            <div className="space-y-3">
              {product.isBundle ? (
                <>
                  <p className="text-sm text-muted-foreground">{t("bundleStockDerivedHint")}</p>
                  <div className="overflow-x-auto rounded-md border">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-xs text-muted-foreground">
                          <th className="p-2">{t("colWarehouse")}</th>
                          <th className="p-2 tabular-nums">{t("bucketAvailable")}</th>
                          <th className="p-2">{t("virtualAvailabilityShort")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(detail?.bundleAvailability ?? []).map((row) => (
                          <tr key={row.warehouseId} className="border-b">
                            <td className="p-2">
                              <span className="font-mono tabular-nums">{row.warehouseCode}</span>
                              <span className="ml-2 text-muted-foreground">{row.warehouseName}</span>
                            </td>
                            <td className="p-2 tabular-nums">{formatNumber(row.available, locale)}</td>
                            <td className="p-2 text-xs text-muted-foreground">{t("virtualAvailability")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("stockTotals")}{" "}
                    <span className="tabular-nums">
                      {formatNumber(product.stock.available, locale)} / {formatNumber(product.stock.reserved, locale)} /{" "}
                      {formatNumber(product.stock.damaged, locale)} / {formatNumber(product.stock.inTransit, locale)}
                    </span>
                  </p>
                  {canViewLedger ? <ComboMovementsNote items={detail?.bundleItems ?? []} /> : null}
                </>
              ) : !product.trackInventory ? (
                <p className="text-sm text-muted-foreground">{t("notCountedHint")}</p>
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">{t("stockByWarehouseHint")}</p>
                  <div className="overflow-x-auto rounded-md border">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-xs text-muted-foreground">
                          <th className="p-2">{t("colWarehouse")}</th>
                          <th className="p-2 tabular-nums">{t("bucketAvailable")}</th>
                          {showExpired ? <th className="p-2 tabular-nums">{tBatches("expired")}</th> : null}
                          <th className="p-2 tabular-nums">{t("bucketReserved")}</th>
                          <th className="p-2 tabular-nums">{t("bucketDamaged")}</th>
                          <th className="p-2 tabular-nums">{t("bucketInTransit")}</th>
                          {canAdjustHere ? <th className="p-2">{t("colActions")}</th> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {detail?.stockByWarehouse.map((row) => (
                          <tr key={row.warehouseId} className="border-b">
                            <td className="p-2">
                              <span className="font-mono tabular-nums">{row.warehouseCode}</span>
                              {row.lowStock ? (
                                <StatusBadge tone="warning" className="ml-2">
                                  {row.alertType === "out_of_stock" ? t("alertOut") : t("alertLow")}
                                </StatusBadge>
                              ) : null}
                            </td>
                            <td className="p-2 tabular-nums">{formatNumber(row.available, locale)}</td>
                            {showExpired ? (
                              <td className="p-2 tabular-nums">
                                {Number(row.expired) > 0 ? <StatusBadge tone="danger">{formatNumber(row.expired, locale)}</StatusBadge> : formatNumber(row.expired, locale)}
                              </td>
                            ) : null}
                            <td className="p-2 tabular-nums">{formatNumber(row.reserved, locale)}</td>
                            <td className="p-2 tabular-nums">{formatNumber(row.damaged, locale)}</td>
                            <td className="p-2 tabular-nums">{formatNumber(row.inTransit, locale)}</td>
                            {canAdjustHere ? (
                              <td className="p-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 cursor-pointer"
                                  aria-label={`${t("adjustStock")} ${row.warehouseCode}`}
                                  onClick={() => setAdjustRow(row)}
                                >
                                  {t("adjustStock")}
                                </Button>
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("stockTotals")}{" "}
                    <span className="tabular-nums">
                      {formatNumber(product.stock.available, locale)} / {formatNumber(product.stock.reserved, locale)} /{" "}
                      {formatNumber(product.stock.damaged, locale)} / {formatNumber(product.stock.inTransit, locale)}
                    </span>
                    {showExpired ? <span className="tabular-nums"> · {tBatches("expiredTotal", { quantity: formatNumber(product.stock.expired, locale) })}</span> : null}
                  </p>
                  {showExpired ? (
                    <ProductBatches productId={product.id} version={stockVersion} />
                  ) : null}
                  {canViewLedger ? (
                    <ProductMovements key={product.id} productId={product.id} version={stockVersion} timeZone={meta.timeZone} />
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {tab === "channels" ? channelsSlot : null}
          {tab === "history" ? historySlot : null}
        </div>
      </SheetContent>
      <StockAdjustSheet open={adjustRow !== null} row={adjustRow} onClose={() => setAdjustRow(null)} />
    </Sheet>
  );
}

function FormSection({ label }: { label: string }) {
  return <h3 className="border-t pt-3 text-sm font-medium first:border-t-0 first:pt-0">{label}</h3>;
}

function CardRow({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

function DimField({
  id,
  name,
  label,
  defaultValue,
}: {
  id: string;
  name: string;
  label: string;
  defaultValue: string;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} inputMode="decimal" defaultValue={defaultValue} className="min-h-11 tabular-nums" />
    </div>
  );
}

/** The items of a Product: a search box that adds a line, and a quantity per line. */
function RecipeEditor({
  parts,
  productId,
  onChange,
  form,
}: {
  parts: RecipePart[];
  productId: string | null;
  onChange: (parts: RecipePart[]) => void;
  form: FormErrors;
}) {
  const t = useTranslations("catalog");
  const tCommon = useTranslations("common");
  const id = useId();
  const full = parts.length >= BUNDLE_MAX_COMPONENTS;

  function add(hit: ProductSearchHit) {
    onChange([...parts, { componentProductId: hit.id, sku: hit.sku, name: hit.name, itemKind: hit.itemKind, quantity: "1", costPrice: hit.costPrice ?? null }]);
    form.clear("bundleItems");
  }

  return (
    <div className="space-y-3 rounded-md border p-3">
      <p className="text-xs text-muted-foreground tabular-nums">
        {t("bundleComponentCount", { count: parts.length, max: BUNDLE_MAX_COMPONENTS })} · {t("bundleQtyHint", { min: 1, max: BUNDLE_MAX_COMPONENT_QTY })}
      </p>
      {parts.length > 0 ? (
        <ul className="space-y-2">
          {parts.map((part, idx) => {
            const errorId = `${id}-${idx}-error`;
            const path = `bundleItems.${idx}.componentProductId`;
            return (
              <li key={part.componentProductId} className="space-y-2 rounded border border-dashed p-2" data-testid="recipe-line">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="break-all font-mono tabular-nums">{part.sku}</span>
                  <span className="min-w-0 text-muted-foreground">{part.name}</span>
                  {part.itemKind === "associated" ? <ItemTypeBadge itemKind="associated" isBundle={false} /> : null}
                </div>
                <FormFieldError form={form} name={path} id={errorId} />
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <Input
                      value={part.quantity}
                      data-field={`bundleItems.${idx}.quantity`}
                      inputMode="numeric"
                      autoComplete="off"
                      aria-label={t("bundleQuantityOf", { sku: part.sku })}
                      className="min-h-11 tabular-nums"
                      onChange={(e) => onChange(parts.map((p, i) => (i === idx ? { ...p, quantity: e.target.value } : p)))}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    aria-label={t("removeItem", { sku: part.sku })}
                    onClick={() => {
                      onChange(parts.filter((_, i) => i !== idx));
                      // Errors are kept by position, which now means another line.
                      form.clear("bundleItems");
                    }}
                  >
                    {tCommon("remove")}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {full ? null : (
        <SkuCombobox
          label={t("addBundleLine")}
          placeholder={t("pickComponent")}
          purpose="component"
          excludeBundles
          excludeProductIds={parts.map((p) => p.componentProductId)}
          forBundleProductId={productId}
          onPick={add}
          errorId={form.messages("bundleItems") ? `${id}-list-error` : undefined}
        />
      )}
      <FormFieldError form={form} name="bundleItems" id={`${id}-list-error`} />
    </div>
  );
}

function ImageThumbActions({
  onRemove,
  onRetry,
  removeLabel,
  retryLabel,
}: {
  onRemove: () => void;
  onRetry?: () => void;
  removeLabel: string;
  retryLabel: string;
}) {
  return (
    <div className="absolute inset-x-0 bottom-0 flex min-h-8 bg-background/90">
      {onRetry ? (
        <button type="button" className="flex-1 cursor-pointer text-xs" onClick={onRetry}>
          {retryLabel}
        </button>
      ) : null}
      <button type="button" className="flex-1 cursor-pointer text-xs" onClick={onRemove}>
        {removeLabel}
      </button>
    </div>
  );
}

function VariantAttributes({
  rows,
  onChange,
}: {
  rows: { key: string; value: string }[];
  onChange: (rows: { key: string; value: string }[]) => void;
}) {
  const t = useTranslations("catalog");
  return (
    <div className="space-y-2 rounded-md border p-3">
      <p className="text-sm font-medium">{t("variantAttributes")}</p>
      {rows.map((row, index) => (
        <div key={index} className="grid gap-2 sm:grid-cols-2">
          <Input aria-label={t("attributeName")} value={row.key} className="min-h-11" onChange={(e) => onChange(rows.map((item, i) => i === index ? { ...item, key: e.target.value } : item))} />
          <Input aria-label={t("attributeValue")} value={row.value} className="min-h-11" onChange={(e) => onChange(rows.map((item, i) => i === index ? { ...item, value: e.target.value } : item))} />
        </div>
      ))}
      <Button type="button" variant="outline" className="min-h-11" onClick={() => onChange([...rows, { key: "", value: "" }])}>
        {t("addAttribute")}
      </Button>
    </div>
  );
}
