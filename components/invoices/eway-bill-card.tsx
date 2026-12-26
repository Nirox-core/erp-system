"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { updateEwayBillDetailsAction } from "@/app/(dashboard)/invoices/actions";
import type { EwayBillError } from "@/app/(dashboard)/invoices/[invoiceId]/eway-bill/route";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import { saveResponse } from "@/lib/download";
import { formatMoney } from "@/lib/format";
import type { EwayBillDetailsDto } from "@/lib/orders/dto";
import { ewayBillDetailsSchema } from "@/lib/orders/schemas";
import { EWAY_BILL_THRESHOLD_INR, TRANSPORT_MODES, VEHICLE_TYPES, type EwayNeed } from "@/lib/tax/eway-bill";
import { EWAY_FORM_FIELDS, ewayFormPayload, ewayFormValues, splitEwayIssues, type EwayDocumentIssue, type EwayFormField, type EwayFormValues } from "@/lib/tax/eway-form";

const REFUSALS = ["below_threshold", "export", "rate_missing", "document_state", "not_india", "india_only", "not_found"] as const;

/**
 * Transport details of one invoice or challan. The warehouse uses it too, so it takes no amount and says nothing about one;
 * `canDownload` (admin / operations, invoice drawer) adds the NIC file, which does contain prices.
 */
export function EwayBillCard({
  invoiceId,
  documentNumber,
  need,
  details,
  timeZone,
  canDownload,
}: {
  invoiceId: string;
  documentNumber?: string;
  need: EwayNeed;
  details: EwayBillDetailsDto;
  timeZone: string;
  canDownload: boolean;
}) {
  const t = useTranslations("eway");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const locale = useLocale();
  const router = useRouter();
  const id = useId();
  const [pending, startTransition] = useTransition();
  const [downloading, setDownloading] = useState(false);
  const [saved, setSaved] = useState(details);
  const [values, setValues] = useState(() => ewayFormValues(details, timeZone));
  const [open, setOpen] = useState(need !== "not_required" || Object.values(details).some((v) => v !== null));
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<EwayFormField, string>>>({});
  const [documentIssues, setDocumentIssues] = useState<EwayDocumentIssue[]>([]);

  // The message is at the top and the buttons are at the bottom: on a phone a refusal would otherwise go unseen.
  const card = useRef<HTMLElement>(null);
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    if (failures > 0) (card.current?.querySelector<HTMLElement>("[aria-invalid=true]") ?? card.current?.querySelector<HTMLElement>("[role=alert]"))?.focus();
  }, [failures]);
  function refuse(text: string) {
    setError(text);
    setFailures((n) => n + 1);
  }

  const savedValues = ewayFormValues(saved, timeZone);
  const dirty = EWAY_FORM_FIELDS.some((f) => values[f] !== savedValues[f]);
  // Somebody else's save arrives with a page refresh: show it, unless something is typed here (that save is refused as stale).
  const incoming = JSON.stringify(details);
  const [seen, setSeen] = useState(incoming);
  if (incoming !== seen) {
    setSeen(incoming);
    if (!dirty) {
      setSaved(details);
      setValues(ewayFormValues(details, timeZone));
    }
  }

  function clearErrors() {
    setError(null);
    setFieldErrors({});
    setDocumentIssues([]);
  }

  const invalidText = (field: EwayFormField, code?: string) => (code === "eway_bill_required" ? t("fieldError.ewayBillNoMissing") : t(`fieldError.${field}`));
  function showFieldErrors(errors: Record<string, string[] | undefined>) {
    const next: Partial<Record<EwayFormField, string>> = {};
    for (const field of EWAY_FORM_FIELDS) {
      const codes = errors[field];
      if (codes?.length) next[field] = invalidText(field, codes[0]);
    }
    setFieldErrors(next);
    return Object.keys(next).length > 0;
  }

  function save(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    clearErrors();
    const payload = { ...ewayFormPayload(invoiceId, values, saved, timeZone), expected: saved };
    const parsed = ewayBillDetailsSchema.safeParse(payload);
    if (!parsed.success && showFieldErrors(parsed.error.flatten().fieldErrors)) {
      refuse(t("fixFields"));
      return;
    }
    startTransition(async () => {
      const result = await updateEwayBillDetailsAction(payload);
      if (!result.ok) {
        refuse(result.fieldErrors && showFieldErrors(result.fieldErrors) ? t("fixFields") : message(result));
        reportError(result);
        return;
      }
      setSaved(result.data.details);
      setValues(ewayFormValues(result.data.details, timeZone));
      toastSuccess(t("saved"));
      router.refresh();
    });
  }

  async function download() {
    clearErrors();
    // The file is built from what is stored, so typed but unsaved details would be missing from it.
    if (dirty) {
      setOpen(true);
      refuse(t("saveFirst"));
      return;
    }
    setDownloading(true);
    try {
      const response = await fetch(`/invoices/${invoiceId}/eway-bill`);
      const json = response.headers.get("content-type")?.includes("application/json") ?? false;
      if (response.ok && json) {
        await saveResponse(response, "eway-bill.json");
        toastSuccess(t("downloaded"));
        return;
      }
      const body = json ? ((await response.json()) as EwayBillError) : null;
      if (body?.error === "incomplete") {
        const { form, document } = splitEwayIssues(body.issues);
        const next: Partial<Record<EwayFormField, string>> = {};
        for (const name of EWAY_FORM_FIELDS) {
          const code = form[name];
          if (code) next[name] = code === "invalid" ? invalidText(name) : t(`issue.${code}`);
        }
        setFieldErrors(next);
        setDocumentIssues(document);
        setOpen(true);
        refuse(t("incomplete"));
        return;
      }
      const refusal = REFUSALS.find((r) => r === body?.error);
      refuse(refusal ? t(`refusal.${refusal}`, { limit: formatMoney(EWAY_BILL_THRESHOLD_INR, "INR", locale) }) : t("downloadFailed"));
    } catch (err) {
      console.warn("[invoices.eway] download failed", err);
      refuse(t("downloadFailed"));
    } finally {
      setDownloading(false);
    }
  }

  const control = (field: EwayFormField) => ({
    id: `${id}-${field}`,
    value: values[field],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
      const value = e.target.value;
      setValues((prev: EwayFormValues) => ({ ...prev, [field]: value }));
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
    },
    ...(fieldErrors[field] ? { "aria-invalid": true, "aria-describedby": `${id}-${field}-error` } : {}),
  });
  const field = (name: EwayFormField, input: React.ReactNode, wide = false) => (
    <div className={wide ? "min-w-0 space-y-1.5 sm:col-span-2" : "min-w-0 space-y-1.5"}>
      <Label htmlFor={`${id}-${name}`}>{t(`field.${name}`)}</Label>
      {input}
      <FieldError id={`${id}-${name}-error`} messages={fieldErrors[name] ? [fieldErrors[name]] : undefined} />
    </div>
  );

  return (
    <section ref={card} aria-labelledby={`${id}-title`} className={`mt-4 space-y-3 rounded-md border p-3 ${need === "not_required" ? "" : "border-amber-600/40"}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${id}-title`} className="min-w-0 text-sm font-medium">
          {t("title")}
          {documentNumber ? <span className="font-mono tabular-nums"> · {documentNumber}</span> : null}
        </h3>
        <StatusBadge tone={saved.ewayBillNo ? "success" : need === "not_required" ? "neutral" : "warning"}>
          {saved.ewayBillNo ? t("status.generated") : t(`status.${need}`)}
        </StatusBadge>
      </div>
      <p className="text-xs text-muted-foreground">{t(`hint.${need}`)}</p>
      {error ? <Alert variant="destructive" tabIndex={-1}>{error}</Alert> : null}
      {documentIssues.length > 0 ? (
        <div className="space-y-1 rounded-md border border-destructive/50 p-3 text-sm">
          <p className="font-medium">{t("document.title")}</p>
          <ul className="list-disc space-y-0.5 pl-4 text-destructive">
            {documentIssues.map((issue) => (
              <li key={`${issue.field}-${issue.row}-${issue.code}`} className="tabular-nums">
                {t(`document.${issue.field}`, { row: issue.row ?? 0 })}: {t(`issue.${issue.code}`)}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{t("document.hint")}</p>
        </div>
      ) : null}
      <Button type="button" variant="outline" className="min-h-11 w-full" aria-expanded={open} aria-controls={`${id}-form`} onClick={() => setOpen((v) => !v)}>
        {open ? t("hideDetails") : t("showDetails")}
      </Button>
      <form id={`${id}-form`} hidden={!open} onSubmit={save} noValidate>
        <fieldset disabled={pending} className="grid min-w-0 gap-3 sm:grid-cols-2">
          {field(
            "transportMode",
            <NativeSelect {...control("transportMode")} className="min-h-11">
              <option value="">{t("choose")}</option>
              {TRANSPORT_MODES.map((mode) => <option key={mode} value={mode}>{t(`mode.${mode}`)}</option>)}
            </NativeSelect>
          )}
          {field("distanceKm", <Input {...control("distanceKm")} inputMode="numeric" autoComplete="off" maxLength={5} className="min-h-11 tabular-nums" />)}
          {field("vehicleNumber", <Input {...control("vehicleNumber")} autoComplete="off" maxLength={20} className="min-h-11 font-mono uppercase tabular-nums" />)}
          {field(
            "vehicleType",
            <NativeSelect {...control("vehicleType")} className="min-h-11">
              <option value="">{t("choose")}</option>
              {VEHICLE_TYPES.map((type) => <option key={type} value={type}>{t(`vehicleType.${type}`)}</option>)}
            </NativeSelect>
          )}
          {field("transporterId", <Input {...control("transporterId")} autoComplete="off" maxLength={20} className="min-h-11 font-mono uppercase tabular-nums" />)}
          {field("transporterName", <Input {...control("transporterName")} autoComplete="off" maxLength={100} className="min-h-11" />)}
          {field("transporterDocNo", <Input {...control("transporterDocNo")} autoComplete="off" maxLength={15} className="min-h-11 font-mono tabular-nums" />)}
          {field("transporterDocDate", <Input {...control("transporterDocDate")} type="date" className="min-h-11 tabular-nums" />)}
          {field("ewayBillNo", <Input {...control("ewayBillNo")} inputMode="numeric" autoComplete="off" maxLength={20} className="min-h-11 font-mono tabular-nums" />)}
          {field("ewayBillGeneratedAt", <Input {...control("ewayBillGeneratedAt")} type="datetime-local" className="min-h-11 tabular-nums" />)}
          <p className="text-xs text-muted-foreground sm:col-span-2">{t("generatedHint")}</p>
          <Button type="submit" className="min-h-11 sm:col-span-2">{pending ? tCommon("saving") : t("save")}</Button>
        </fieldset>
      </form>
      {canDownload && need === "required" ? (
        <Button type="button" variant="outline" className="min-h-11 w-full whitespace-normal" disabled={downloading || pending} onClick={download}>
          {downloading ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          {t("download")}
        </Button>
      ) : null}
    </section>
  );
}
