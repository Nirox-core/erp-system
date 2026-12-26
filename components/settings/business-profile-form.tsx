"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";

import { updateBusinessProfileAction } from "@/app/(dashboard)/settings/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { CURRENCIES, TAX_REGIMES, TIMEZONES } from "@/lib/onboarding/schema";
import type { BusinessProfileDTO } from "@/lib/tenant/queries";
import type { TaxIdKind } from "@/lib/tenant/tax-registration";

/** What the form shows, without the version stamps. */
function contentOf(p: BusinessProfileDTO): string {
  return JSON.stringify({ ...p, updatedAt: null, taxProfile: p.taxProfile && { ...p.taxProfile, updatedAt: null } });
}

export function BusinessProfileForm({ initial }: { initial: BusinessProfileDTO }) {
  const t = useTranslations("settings.businessProfile");
  const tOnb = useTranslations("onboarding");
  const tErr = useTranslations("settings.businessProfileErrors");
  const tErrors = useTranslations("errors");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const locale = useLocale();

  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState(initial.updatedAt);
  const [expectedTaxUpdatedAt, setExpectedTaxUpdatedAt] = useState(initial.taxProfile?.updatedAt ?? null);
  const contentRef = useRef(contentOf(initial));
  const editedRef = useRef(false);
  const [formKey, setFormKey] = useState(0);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  // Another save (e.g. Branding) bumps the tenant stamp; follow it. But when a colleague changed what this form shows,
  // an edited form keeps its old stamp: the save is then refused as stale instead of undoing their change.
  useEffect(() => {
    const taxUpdatedAt = initial.taxProfile?.updatedAt ?? null;
    const content = contentOf(initial);
    const ownSave = initial.updatedAt === expectedUpdatedAt && taxUpdatedAt === expectedTaxUpdatedAt;
    if (content !== contentRef.current && !ownSave) {
      if (editedRef.current) {
        setChangedElsewhere(true);
        return;
      }
      setFormKey((k) => k + 1);
    }
    contentRef.current = content;
    setChangedElsewhere(false);
    setExpectedUpdatedAt(initial.updatedAt);
    setExpectedTaxUpdatedAt(taxUpdatedAt);
  }, [initial, expectedUpdatedAt, expectedTaxUpdatedAt]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [pending, startTransition] = useTransition();

  const regionNames = useMemo(() => new Intl.DisplayNames([locale], { type: "region" }), [locale]);
  const countryLabel = regionNames.of(initial.countryCode) ?? initial.countryCode;

  const tax = initial.taxProfile;
  const taxIdKind: TaxIdKind = tax?.taxIdKind ?? "tax_id";

  function mapFieldError(field: string, code: string): string {
    if (field === "baseCurrency" && code === "base_currency_locked") return tErr("base_currency_locked");
    if (field === "taxId" || field === "homeRegion" || field === "eori") {
      const key = code as Parameters<typeof tErr>[0];
      try {
        return tErr(key);
      } catch {
        return code;
      }
    }
    const addrKey = code as Parameters<typeof tErr>[0];
    try {
      return tErr(addrKey);
    } catch {
      return code;
    }
  }

  function taxIdLabel(kind: TaxIdKind): string {
    if (kind === "gstin") return t("taxIdGstin");
    if (kind === "vat") return t("taxIdVat");
    if (kind === "trn") return t("taxIdTrn");
    if (kind === "ein") return t("taxIdEin");
    if (kind === "bn") return t("taxIdBn");
    return t("taxIdGeneric");
  }

  function homeRegionLabel(regime: string): string {
    if (regime === "IN_GST") return t("homeStateGst");
    return t("homeRegion");
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!initial.canEdit) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setSuccess(null);
    setFieldErrors({});

    const payload = {
      expectedUpdatedAt,
      expectedTaxProfileUpdatedAt: expectedTaxUpdatedAt,
      name: String(fd.get("name") ?? ""),
      legalName: String(fd.get("legalName") ?? "") || null,
      supportEmail: String(fd.get("supportEmail") ?? "") || null,
      supportPhone: String(fd.get("supportPhone") ?? "") || null,
      address: {
        line1: String(fd.get("line1") ?? "") || null,
        line2: String(fd.get("line2") ?? "") || null,
        city: String(fd.get("city") ?? "") || null,
        region: String(fd.get("region") ?? "") || null,
        postalCode: String(fd.get("postalCode") ?? "") || null,
      },
      timezone: String(fd.get("timezone") ?? "UTC") as (typeof TIMEZONES)[number],
      weightUnit: String(fd.get("weightUnit") ?? "kg") as "kg" | "lb",
      dimensionUnit: String(fd.get("dimensionUnit") ?? "cm") as "cm" | "in",
      invoiceFooter: String(fd.get("invoiceFooter") ?? "") || null,
      // An empty field is sent as "": that clears the saved value, a missing one would keep it.
      upiId: String(fd.get("upiId") ?? ""),
      upiPayeeName: String(fd.get("upiPayeeName") ?? ""),
      // A disabled (locked) select is not in FormData; send the stored currency, never a default.
      baseCurrency: String(initial.baseCurrencyLocked ? initial.baseCurrency : (fd.get("baseCurrency") ?? initial.baseCurrency)) as (typeof CURRENCIES)[number],
      tax: {
        taxId: String(fd.get("taxId") ?? "") || null,
        homeRegion: String(fd.get("homeRegion") ?? "") || null,
        eori: String(fd.get("eori") ?? "") || null,
      },
    };

    startTransition(async () => {
      const res = await updateBusinessProfileAction(payload);
      if (!res.ok) {
        if (res.error === "stale") {
          setError(tErrors("stale"));
          router.refresh();
          return;
        }
        if (res.fieldErrors) {
          const next: Record<string, string[]> = {};
          for (const [key, val] of Object.entries(res.fieldErrors)) {
            if (val?.length) next[key] = val.map((code) => mapFieldError(key, code));
          }
          setFieldErrors(next);
        }
        setError(message(res));
        return;
      }
      editedRef.current = false;
      setExpectedUpdatedAt(res.data.updatedAt);
      setExpectedTaxUpdatedAt(res.data.taxProfileUpdatedAt);
      setSuccess(tCommon("saved"));
    });
  }

  const readOnly = !initial.canEdit;

  return (
    <form key={formKey} onSubmit={onSubmit} onInput={() => void (editedRef.current = true)} className="space-y-4" noValidate>
      {changedElsewhere ? <Alert>{tCommon("changedElsewhere")}</Alert> : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {success ? <Alert variant="success">{success}</Alert> : null}
      {!initial.canEdit ? <p className="text-sm text-muted-foreground">{t("readOnlyHint")}</p> : null}
      {initial.baseCurrencyLocked ? (
        <Alert>
          <p className="text-sm">{t("currencyLockedNotice")}</p>
        </Alert>
      ) : null}
      <fieldset disabled={readOnly || pending} className="space-y-4">
        <ReadOnlyField label={t("country")} value={countryLabel} />
        {tax ? (
          <ReadOnlyField
            label={t("taxRegime")}
            value={`${tax.name}${
              TAX_REGIMES.includes(tax.regime as (typeof TAX_REGIMES)[number])
                ? ` · ${tOnb(`regimes.${tax.regime}` as Parameters<typeof tOnb>[0])}`
                : ""
            }`}
          />
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="bp-name">{tOnb("businessName")}</Label>
            <Input id="bp-name" name="name" defaultValue={initial.name} required minLength={2} className="min-h-11" />
            <FieldError id="bp-name-error" messages={fieldErrors.name} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bp-legal">{tOnb("legalName")}</Label>
            <Input id="bp-legal" name="legalName" defaultValue={initial.legalName ?? ""} className="min-h-11" />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="bp-support-email">{t("supportEmail")}</Label>
            <Input
              id="bp-support-email"
              name="supportEmail"
              type="email"
              defaultValue={initial.supportEmail ?? ""}
              className="min-h-11"
            />
            <FieldError id="bp-support-email-error" messages={fieldErrors.supportEmail} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bp-support-phone">{t("supportPhone")}</Label>
            <Input id="bp-support-phone" name="supportPhone" defaultValue={initial.supportPhone ?? ""} className="min-h-11" />
            <FieldError id="bp-support-phone-error" messages={fieldErrors.supportPhone} />
          </div>
        </div>

        <h3 className="border-t pt-3 text-sm font-medium">{t("addressTitle")}</h3>
        <div className="space-y-1.5">
          <Label htmlFor="bp-line1">{t("addressLine1")}</Label>
          <Input id="bp-line1" name="line1" defaultValue={initial.address.line1 ?? ""} className="min-h-11" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bp-line2">{t("addressLine2")}</Label>
          <Input id="bp-line2" name="line2" defaultValue={initial.address.line2 ?? ""} className="min-h-11" />
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="bp-city">{tOnb("city")}</Label>
            <Input id="bp-city" name="city" defaultValue={initial.address.city ?? ""} className="min-h-11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bp-region">{t("region")}</Label>
            <Input id="bp-region" name="region" defaultValue={initial.address.region ?? ""} className="min-h-11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bp-postal">{tOnb("postalCode")}</Label>
            <Input id="bp-postal" name="postalCode" defaultValue={initial.address.postalCode ?? ""} className="min-h-11" />
            <FieldError id="bp-postal-error" messages={fieldErrors.postalCode} />
          </div>
        </div>

        <h3 className="border-t pt-3 text-sm font-medium">{t("regionPrefsTitle")}</h3>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="bp-currency">{tOnb("currency")}</Label>
            <NativeSelect
              id="bp-currency"
              name="baseCurrency"
              defaultValue={initial.baseCurrency ?? "USD"}
              disabled={initial.baseCurrencyLocked}
              className="min-h-11"
            >
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </NativeSelect>
            <FieldError id="bp-currency-error" messages={fieldErrors.baseCurrency} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="bp-tz">{tOnb("timezone")}</Label>
            <NativeSelect id="bp-tz" name="timezone" defaultValue={initial.timezone ?? "UTC"} className="min-h-11">
              {TIMEZONES.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bp-weight">{tOnb("weightUnit")}</Label>
            <NativeSelect id="bp-weight" name="weightUnit" defaultValue={initial.weightUnit ?? "kg"} className="min-h-11">
              <option value="kg">{tOnb("kg")}</option>
              <option value="lb">{tOnb("lb")}</option>
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bp-dim">{tOnb("dimensionUnit")}</Label>
            <NativeSelect id="bp-dim" name="dimensionUnit" defaultValue={initial.dimensionUnit ?? "cm"} className="min-h-11">
              <option value="cm">{tOnb("cm")}</option>
              <option value="in">{tOnb("in")}</option>
            </NativeSelect>
          </div>
        </div>

        {tax ? (
          <>
            <h3 className="border-t pt-3 text-sm font-medium">{t("taxRegistrationTitle")}</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="bp-tax-id">{taxIdLabel(taxIdKind)}</Label>
                <Input
                  id="bp-tax-id"
                  name="taxId"
                  defaultValue={tax.taxId ?? ""}
                  className="min-h-11 font-mono tabular-nums"
                  autoComplete="off"
                />
                <FieldError id="bp-tax-id-error" messages={fieldErrors.taxId} />
              </div>
              {tax.usesHomeRegion ? (
                <div className="space-y-1.5">
                  <Label htmlFor="bp-home-region">{homeRegionLabel(tax.regime)}</Label>
                  <Input
                    id="bp-home-region"
                    name="homeRegion"
                    defaultValue={tax.homeRegion ?? ""}
                    className="min-h-11 font-mono tabular-nums"
                  />
                  <FieldError id="bp-home-region-error" messages={fieldErrors.homeRegion} />
                </div>
              ) : null}
              {tax.usesEori ? (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="bp-eori">{t("eori")}</Label>
                  <Input id="bp-eori" name="eori" defaultValue={tax.eori ?? ""} className="min-h-11 font-mono tabular-nums" />
                  <FieldError id="bp-eori-error" messages={fieldErrors.eori} />
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {/* UPI pays rupees only: elsewhere these fields would just be noise. */}
        {initial.countryCode === "IN" || initial.baseCurrency === "INR" || initial.upiId || initial.upiPayeeName ? (
          <>
          <h3 className="border-t pt-3 text-sm font-medium">{t("upiTitle")}</h3>
          <p id="bp-upi-hint" className="text-xs text-muted-foreground">{t("upiHint")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bp-upi-id">{t("upiId")}</Label>
              <Input id="bp-upi-id" name="upiId" defaultValue={initial.upiId ?? ""} maxLength={321} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={Boolean(fieldErrors.upiId)} aria-describedby="bp-upi-hint bp-upi-id-error" className="min-h-11 font-mono" />
              <FieldError id="bp-upi-id-error" messages={fieldErrors.upiId} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bp-upi-name">{t("upiPayeeName")}</Label>
              <Input id="bp-upi-name" name="upiPayeeName" defaultValue={initial.upiPayeeName ?? ""} maxLength={99} autoComplete="off" aria-invalid={Boolean(fieldErrors.upiPayeeName)} aria-describedby="bp-upi-name-error" className="min-h-11" />
              <FieldError id="bp-upi-name-error" messages={fieldErrors.upiPayeeName} />
            </div>
          </div>
          </>
        ) : null}

        <div className="space-y-1.5">
          <Label htmlFor="bp-invoice-footer">{t("invoiceFooter")}</Label>
          <Textarea id="bp-invoice-footer" name="invoiceFooter" rows={3} defaultValue={initial.invoiceFooter ?? ""} />
        </div>

        {initial.canEdit ? (
          <Button type="submit" className="min-h-11 cursor-pointer">
            {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
        ) : null}
      </fieldset>
    </form>
  );
}

function ReadOnlyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="text-sm">
      <p className="text-muted-foreground">{label}</p>
      <p className="font-medium">{value}</p>
    </div>
  );
}