"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useState, useTransition } from "react";

import { recropOrderLabelAction, uploadOrderLabelAction } from "@/app/(dashboard)/logistics/label-actions";
import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { formatDateTime } from "@/lib/format";
import {
  clientLabelFileError,
  cropBoxForSubmit,
  defaultPresetForChannel,
  pdfCropToUi,
  uiCropToPdf,
  type UiCropEdges,
} from "@/lib/logistics/crop-ui";
import { LABEL_PRESETS, PRESET_CROP_BOXES, type CropBox, type LabelPreset } from "@/lib/logistics/label-crop";
import type { OrderLabelView, StoreCropPrefView } from "@/lib/logistics/label-dto";
import type { LabelStatus } from "@/lib/logistics/label-status";

const PRESET_LABEL: Record<LabelPreset, "presetFlipkart" | "presetMeesho" | "presetAmazon" | "presetCustom"> = {
  flipkart: "presetFlipkart",
  meesho: "presetMeesho",
  amazon: "presetAmazon",
  custom: "presetCustom",
};

function statusTone(status: LabelStatus): "warning" | "info" | "success" {
  if (status === "printed") return "success";
  if (status === "ready") return "info";
  return "warning";
}

function edgesFromBox(box: CropBox): UiCropEdges {
  return pdfCropToUi(box);
}

function CropPreview({ edges }: { edges: UiCropEdges }) {
  const t = useTranslations("logistics.labels");
  const width = Math.max(0.05, 1 - edges.left - edges.right);
  const height = Math.max(0.05, 1 - edges.top - edges.bottom);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <p className="mb-1 text-xs text-muted-foreground">{t("pagePreview")}</p>
        <div className="relative mx-auto aspect-[210/297] w-full max-w-[12rem] overflow-hidden rounded-md border bg-muted" aria-hidden="true">
          <div
            className="absolute border-2 border-tenant bg-tenant/15"
            style={{
              top: `${edges.top * 100}%`,
              left: `${edges.left * 100}%`,
              width: `${width * 100}%`,
              height: `${height * 100}%`,
            }}
          />
        </div>
      </div>
      <div>
        <p className="mb-1 text-xs text-muted-foreground">{t("thermalPreview")}</p>
        <div
          className="relative mx-auto aspect-[2/3] w-full max-w-[8rem] overflow-hidden rounded-md border bg-background"
          role="img"
          aria-label={t("thermalPreview")}
        >
          <div
            className="absolute inset-0 origin-top-left bg-muted"
            style={{
              width: `${100 / width}%`,
              height: `${100 / height}%`,
              transform: `translate(${(-edges.left / width) * 100}%, ${(-edges.top / height) * 100}%)`,
            }}
          >
            <div
              className="absolute border-2 border-tenant bg-tenant/20"
              style={{
                top: `${edges.top * 100}%`,
                left: `${edges.left * 100}%`,
                width: `${width * 100}%`,
                height: `${height * 100}%`,
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function EdgeField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (next: number) => void;
}) {
  const t = useTranslations("logistics.labels");
  const pct = Math.round(value * 1000) / 10;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <input
          id={`${id}-range`}
          type="range"
          min={0}
          max={90}
          step={0.5}
          value={pct}
          aria-label={t("edgeSlider", { edge: label })}
          className="h-11 min-h-11 flex-1"
          onChange={(e) => onChange(Number(e.target.value) / 100)}
        />
        <Input
          id={id}
          data-field={id}
          inputMode="decimal"
          className="min-h-11 w-20 tabular-nums"
          value={String(pct)}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n)) onChange(Math.min(90, Math.max(0, n)) / 100);
          }}
        />
      </div>
    </div>
  );
}

export type LabelDraft = {
  file: File | null;
  preset: LabelPreset;
  cropBox: CropBox;
  rememberStore: boolean;
};

export function initialLabelDraft(channel: string, pref: StoreCropPrefView | null | undefined): LabelDraft {
  const preset = pref?.preset ?? defaultPresetForChannel(channel);
  return {
    file: null,
    preset,
    cropBox: pref?.cropBox ?? PRESET_CROP_BOXES[preset],
    rememberStore: true,
  };
}

export function OrderLabelCropFields({
  draft,
  onChange,
  fileRequired,
  showFile = true,
}: {
  draft: LabelDraft;
  onChange: (next: LabelDraft) => void;
  fileRequired?: boolean;
  showFile?: boolean;
}) {
  const t = useTranslations("logistics.labels");
  const edges = edgesFromBox(draft.cropBox);

  function setPreset(preset: LabelPreset) {
    onChange({ ...draft, preset, cropBox: PRESET_CROP_BOXES[preset] });
  }
  function setEdge(key: keyof UiCropEdges, value: number) {
    onChange({ ...draft, cropBox: uiCropToPdf(draft.cropBox.pageIndex, { ...edges, [key]: value }) });
  }

  return (
    <div className="space-y-3">
      {showFile ? (
        <div className="space-y-1.5">
          <Label htmlFor="label-file">{t("pdfFile")}</Label>
          <Input
            id="label-file"
            data-field="file"
            type="file"
            accept="application/pdf"
            required={fileRequired}
            className="min-h-11"
            onChange={(e) => onChange({ ...draft, file: e.target.files?.[0] ?? null })}
          />
          <p className="text-xs text-muted-foreground">{t("pdfHint")}</p>
        </div>
      ) : null}
      <div className="space-y-1.5">
        <Label htmlFor="label-preset">{t("preset")}</Label>
        <NativeSelect id="label-preset" data-field="preset" className="min-h-11" value={draft.preset} onChange={(e) => setPreset(e.target.value as LabelPreset)}>
          {LABEL_PRESETS.map((preset) => (
            <option key={preset} value={preset}>
              {t(PRESET_LABEL[preset])}
            </option>
          ))}
        </NativeSelect>
      </div>
      <CropPreview edges={edges} />
      <div className="grid gap-3 sm:grid-cols-2">
        <EdgeField id="crop-top" label={t("edgeTop")} value={edges.top} onChange={(v) => setEdge("top", v)} />
        <EdgeField id="crop-bottom" label={t("edgeBottom")} value={edges.bottom} onChange={(v) => setEdge("bottom", v)} />
        <EdgeField id="crop-left" label={t("edgeLeft")} value={edges.left} onChange={(v) => setEdge("left", v)} />
        <EdgeField id="crop-right" label={t("edgeRight")} value={edges.right} onChange={(v) => setEdge("right", v)} />
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4"
          checked={draft.rememberStore}
          onChange={(e) => onChange({ ...draft, rememberStore: e.target.checked })}
        />
        {t("rememberStore")}
      </label>
    </div>
  );
}

export function buildLabelFormData(orderId: string, draft: LabelDraft): FormData {
  const fd = new FormData();
  fd.set("orderId", orderId);
  fd.set("preset", draft.preset);
  const cropBox = cropBoxForSubmit(draft.preset, draft.cropBox);
  if (cropBox) fd.set("cropBox", JSON.stringify(cropBox));
  fd.set("rememberStore", draft.rememberStore ? "1" : "0");
  if (draft.file) fd.set("file", draft.file);
  return fd;
}

export function OrderLabelPanel({
  orderId,
  channel,
  label,
  canDispatch,
  timeZone,
}: {
  orderId: string;
  channel: string;
  label: OrderLabelView;
  canDispatch: boolean;
  timeZone: string;
}) {
  const t = useTranslations("logistics.labels");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const fields = useFormErrors({ groupKey: `order-label-${orderId}`, labels: { file: t("pdfFile") } });
  const [pending, startTransition] = useTransition();
  const [mode, setMode] = useState<"idle" | "upload" | "recrop">(label.status === "missing" ? "upload" : "idle");
  const [draft, setDraft] = useState<LabelDraft>(() => ({
    file: null,
    preset: label.preset ?? defaultPresetForChannel(channel),
    cropBox: label.cropBox ?? PRESET_CROP_BOXES[label.preset ?? defaultPresetForChannel(channel)],
    rememberStore: true,
  }));
  const [error, setError] = useState<string | null>(null);
  const printHref = (kind: "cropped" | "original" | "item-sheet") => `/logistics/labels/${orderId}?kind=${kind}`;

  useEffect(() => {
    setDraft({
      file: null,
      preset: label.preset ?? defaultPresetForChannel(channel),
      cropBox: label.cropBox ?? PRESET_CROP_BOXES[label.preset ?? defaultPresetForChannel(channel)],
      rememberStore: true,
    });
    setMode(label.status === "missing" ? "upload" : "idle");
  }, [channel, label.cropBox?.height, label.cropBox?.pageIndex, label.cropBox?.width, label.cropBox?.x, label.cropBox?.y, label.preset, label.status, orderId]);

  const statusText = useMemo(() => {
    if (label.status === "printed") {
      return t("printedDetail", {
        count: label.printCount,
        when: label.printedAt ? formatDateTime(label.printedAt, locale, timeZone) : "—",
      });
    }
    return t(label.status);
  }, [label.printCount, label.printedAt, label.status, locale, t, timeZone]);

  function upload() {
    const fileError = clientLabelFileError(draft.file);
    if (fileError) {
      setError(t(`error.${fileError}`));
      fields.show({ file: fileError });
      return;
    }
    setError(null);
    startTransition(async () => {
      const result = await uploadOrderLabelAction(buildLabelFormData(orderId, draft));
      if (!result.ok) {
        setError(fields.report(result, message) ?? message(result));
        return;
      }
      fields.saved();
      setMode("idle");
      router.refresh();
    });
  }

  function recrop() {
    setError(null);
    startTransition(async () => {
      const result = await recropOrderLabelAction({
        orderId,
        preset: draft.preset,
        cropBox: cropBoxForSubmit(draft.preset, draft.cropBox),
        rememberStore: draft.rememberStore,
      });
      if (!result.ok) {
        setError(fields.report(result, message) ?? message(result));
        return;
      }
      fields.saved();
      setMode("idle");
      router.refresh();
    });
  }

  return (
    <section aria-labelledby={`order-label-${orderId}`} className="mt-4 space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`order-label-${orderId}`} className="text-sm font-medium">
          {t("title")}
        </h3>
        <StatusBadge tone={statusTone(label.status)}>{t(label.status)}</StatusBadge>
      </div>
      {label.status === "printed" ? <p className="text-sm tabular-nums text-muted-foreground">{statusText}</p> : null}
      {canDispatch ? (
        <div className="flex flex-wrap gap-2">
          {label.status !== "missing" ? (
            <>
              <Button variant="outline" className="min-h-11" asChild>
                <a href={printHref("cropped")} target="_blank" rel="noopener noreferrer">
                  {t("labelOnly")}
                </a>
              </Button>
              <Button variant="outline" className="min-h-11" asChild>
                <a href={printHref("original")} target="_blank" rel="noopener noreferrer">
                  {t("fullFile")}
                </a>
              </Button>
            </>
          ) : null}
          <Button variant="outline" className="min-h-11" asChild>
            <a href={printHref("item-sheet")} target="_blank" rel="noopener noreferrer">
              {t("itemSheet")}
            </a>
          </Button>
          <Button type="button" variant="outline" className="min-h-11" onClick={() => setMode(label.status === "missing" ? "upload" : "upload")}>
            {label.status === "missing" ? t("attach") : t("replace")}
          </Button>
          {label.status !== "missing" ? (
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setMode("recrop")}>
              {t("recrop")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {canDispatch && mode !== "idle" ? (
        <ErrorForm
          form={fields}
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (mode === "recrop") recrop();
            else upload();
          }}
        >
          <fieldset disabled={pending} className="space-y-3">
            {mode === "upload" ? <OrderLabelCropFields draft={draft} onChange={setDraft} fileRequired /> : null}
            {mode === "recrop" ? (
              <OrderLabelCropFields
                draft={{ ...draft, file: null }}
                onChange={(next) => setDraft({ ...next, file: null })}
                showFile={false}
              />
            ) : null}
            {mode === "recrop" ? <p className="text-xs text-muted-foreground">{t("recropHint")}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="min-h-11" disabled={pending}>
                {pending ? t("saving") : mode === "recrop" ? t("saveCrop") : t("saveLabel")}
              </Button>
              {label.status !== "missing" ? (
                <Button type="button" variant="outline" className="min-h-11" onClick={() => setMode("idle")}>
                  {t("cancel")}
                </Button>
              ) : null}
            </div>
          </fieldset>
        </ErrorForm>
      ) : null}
    </section>
  );
}
