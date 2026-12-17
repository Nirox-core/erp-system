"use client";

import { Check } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { completeOnboardingAction } from "@/app/onboarding/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import {
  COUNTRY_CODES,
  COUNTRY_PRESETS,
  CURRENCIES,
  onboardingSchema,
  STEP_FIELDS,
  TAX_REGIMES,
  TIMEZONES,
  type CountryCode,
  type OnboardingInput,
} from "@/lib/onboarding/schema";
import { cn } from "@/lib/utils";

type FormValues = Omit<OnboardingInput, "idempotencyKey">;
type FieldName = keyof FormValues;
type FieldErrors = Partial<Record<FieldName, boolean>>;

const STEP_KEYS = ["step1", "step2", "step3", "step4"] as const;

function initialValues(country: CountryCode): FormValues {
  const p = COUNTRY_PRESETS[country];
  return {
    businessName: "",
    legalName: "",
    countryCode: country,
    baseCurrency: p.currency,
    timezone: p.timezone,
    weightUnit: p.weight,
    dimensionUnit: p.dimension,
    taxRegime: p.tax,
    taxProfileName: "",
    taxId: "",
    pricesIncludeTax: country === "IN" || country === "GB" || country === "AE",
    locationType: "warehouse",
    locationCode: "WH-01",
    locationName: "",
    locationCity: "",
    locationPostalCode: "",
    channelMode: "sandbox",
  };
}

export function OnboardingWizard({
  countryNames,
  currencyNames,
  defaultCountry,
}: {
  /** Display names are resolved on the server so SSR and hydration render identical text. */
  countryNames: Record<CountryCode, string>;
  currencyNames: Record<string, string>;
  defaultCountry: CountryCode;
}) {
  const t = useTranslations("onboarding");
  const tErr = useTranslations("errors");
  const [step, setStep] = useState(0);
  const [values, setValues] = useState<FormValues>(() => initialValues(defaultCountry));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  // One key per wizard instance: double-clicks and retries hit the same idempotent RPC call.
  const idempotencyKey = useRef<string | null>(null);
  // Focus management: after a step change or failed validation, move focus to the first
  // invalid field or the new step's heading — once its DOM exists (not before render).
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    if (focusTick === 0) return;
    const id = pendingFocus.current;
    pendingFocus.current = null;
    const target = id ? document.getElementById(id) : null;
    (target ?? headingRef.current)?.focus();
  }, [focusTick]);

  function goToStep(index: number, focusId: string | null = null) {
    pendingFocus.current = focusId;
    setStep(index);
    setFocusTick((n) => n + 1);
  }

  function set<K extends FieldName>(name: K, value: FormValues[K]) {
    setValues((v) => ({ ...v, [name]: value }));
    setFieldErrors((e) => ({ ...e, [name]: false }));
  }

  function applyCountry(code: CountryCode) {
    const p = COUNTRY_PRESETS[code];
    setValues((v) => ({
      ...v,
      countryCode: code,
      baseCurrency: p.currency,
      timezone: p.timezone,
      weightUnit: p.weight,
      dimensionUnit: p.dimension,
      taxRegime: p.tax,
    }));
  }

  function validateStep(index: number): boolean {
    const fields = STEP_FIELDS[index];
    const mask = Object.fromEntries(fields.map((f) => [f, true])) as Partial<Record<FieldName, true>>;
    const result = onboardingSchema.omit({ idempotencyKey: true }).pick(mask).safeParse(values);
    if (result.success) return true;
    const next: FieldErrors = {};
    for (const issue of result.error.issues) {
      const key = issue.path[0];
      if (typeof key === "string") next[key as FieldName] = true;
    }
    setFieldErrors(next);
    const first = fields.find((f) => next[f]);
    goToStep(index, first ? `ob-${first}` : null);
    return false;
  }

  function goNext() {
    if (validateStep(step)) goToStep(Math.min(step + 1, STEP_KEYS.length - 1));
  }

  function submit() {
    for (let i = 0; i < STEP_KEYS.length; i++) {
      if (!validateStep(i)) return; // validateStep moved to step i and queued focus
    }
    idempotencyKey.current ??= crypto.randomUUID();
    const key = idempotencyKey.current;
    setServerError(null);
    startTransition(async () => {
      // On success the action redirects; it only returns on failure.
      const result = await completeOnboardingAction({ ...values, idempotencyKey: key });
      if (result.fieldErrors) {
        const next: FieldErrors = {};
        for (const name of Object.keys(result.fieldErrors)) next[name as FieldName] = true;
        setFieldErrors(next);
        const badStep = STEP_FIELDS.findIndex((fields) => fields.some((f) => next[f]));
        if (badStep >= 0) {
          const firstBad = STEP_FIELDS[badStep]?.find((f) => next[f]);
          goToStep(badStep, firstBad ? `ob-${firstBad}` : null);
        }
      }
      setServerError(tErr(result.error, { detail: result.detail ? ` (${result.detail})` : "" }));
    });
  }

  function field(name: FieldName, label: string, control: React.ReactNode, hint?: string) {
    const invalid = Boolean(fieldErrors[name]);
    return (
      <div className="space-y-1.5">
        <Label htmlFor={`ob-${name}`}>{label}</Label>
        {control}
        {hint ? (
          <p id={`ob-${name}-hint`} className="text-xs text-muted-foreground">
            {hint}
          </p>
        ) : null}
        {invalid ? (
          <p id={`ob-${name}-error`} className="text-xs text-destructive" role="alert">
            {t("fieldInvalid")}
          </p>
        ) : null}
      </div>
    );
  }

  function aria(name: FieldName, hasHint = false) {
    const invalid = Boolean(fieldErrors[name]);
    const describedBy = [hasHint ? `ob-${name}-hint` : null, invalid ? `ob-${name}-error` : null]
      .filter(Boolean)
      .join(" ");
    return {
      id: `ob-${name}`,
      "aria-invalid": invalid || undefined,
      "aria-describedby": describedBy || undefined,
    } as const;
  }

  const textInput = (name: FieldName, extra: React.ComponentProps<"input"> = {}, hasHint = false) => (
    <Input
      {...aria(name, hasHint)}
      className="min-h-11"
      value={String(values[name] ?? "")}
      onChange={(e) => set(name, e.target.value as never)}
      {...extra}
    />
  );

  return (
    <div className="space-y-6">
      <nav aria-label={t("steps")}>
        <ol className="grid grid-cols-4 gap-2">
          {STEP_KEYS.map((key, i) => (
            <li key={key} className="min-w-0">
              <div
                className={cn(
                  "h-1 rounded-full bg-muted",
                  i <= step && "bg-[hsl(var(--tenant-accent))]"
                )}
                aria-hidden="true"
              />
              <p
                className={cn(
                  "mt-2 hidden truncate text-xs sm:block",
                  i === step ? "font-medium text-foreground" : "text-muted-foreground"
                )}
                aria-current={i === step ? "step" : undefined}
              >
                {t(key)}
              </p>
            </li>
          ))}
        </ol>
      </nav>

      <Card className="shadow-none">
        <CardHeader className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground tabular-nums">
            {t("stepOf", { current: step + 1, total: STEP_KEYS.length })}
          </p>
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold outline-none">
            {t(STEP_KEYS[step])}
          </h2>
        </CardHeader>
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (step < STEP_KEYS.length - 1) goNext();
            else submit();
          }}
        >
          <CardContent className="space-y-4">
            {serverError ? <Alert variant="destructive">{serverError}</Alert> : null}

            {step === 0 ? (
              <>
                {field(
                  "businessName",
                  t("businessName"),
                  textInput("businessName", { autoComplete: "organization", maxLength: 120 }, true),
                  t("businessNameHint")
                )}
                {field(
                  "legalName",
                  `${t("legalName")} (${t("optional")})`,
                  textInput("legalName", { maxLength: 200 })
                )}
                {field(
                  "countryCode",
                  t("country"),
                  <NativeSelect
                    {...aria("countryCode")}
                    className="min-h-11"
                    value={values.countryCode}
                    onChange={(e) => applyCountry(e.target.value as CountryCode)}
                  >
                    {COUNTRY_CODES.map((c) => (
                      <option key={c} value={c}>
                        {countryNames[c]}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </>
            ) : null}

            {step === 1 ? (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  {field(
                    "baseCurrency",
                    t("currency"),
                    <NativeSelect
                      {...aria("baseCurrency")}
                      className="min-h-11"
                      value={values.baseCurrency}
                      onChange={(e) => set("baseCurrency", e.target.value as FormValues["baseCurrency"])}
                    >
                      {CURRENCIES.map((c) => (
                        <option key={c} value={c}>
                          {c} · {currencyNames[c] ?? c}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                  {field(
                    "timezone",
                    t("timezone"),
                    <NativeSelect
                      {...aria("timezone")}
                      className="min-h-11"
                      value={values.timezone}
                      onChange={(e) => set("timezone", e.target.value as FormValues["timezone"])}
                    >
                      {TIMEZONES.map((z) => (
                        <option key={z} value={z}>
                          {z}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                  {field(
                    "weightUnit",
                    t("weightUnit"),
                    <NativeSelect
                      {...aria("weightUnit")}
                      className="min-h-11"
                      value={values.weightUnit}
                      onChange={(e) => set("weightUnit", e.target.value as FormValues["weightUnit"])}
                    >
                      <option value="kg">{t("kg")}</option>
                      <option value="lb">{t("lb")}</option>
                    </NativeSelect>
                  )}
                  {field(
                    "dimensionUnit",
                    t("dimensionUnit"),
                    <NativeSelect
                      {...aria("dimensionUnit")}
                      className="min-h-11"
                      value={values.dimensionUnit}
                      onChange={(e) => set("dimensionUnit", e.target.value as FormValues["dimensionUnit"])}
                    >
                      <option value="cm">{t("cm")}</option>
                      <option value="in">{t("in")}</option>
                    </NativeSelect>
                  )}
                </div>
                {field(
                  "taxRegime",
                  t("taxRegime"),
                  <NativeSelect
                    {...aria("taxRegime")}
                    className="min-h-11"
                    value={values.taxRegime}
                    onChange={(e) => set("taxRegime", e.target.value as FormValues["taxRegime"])}
                  >
                    {TAX_REGIMES.map((r) => (
                      <option key={r} value={r}>
                        {t(`regimes.${r}`)}
                      </option>
                    ))}
                  </NativeSelect>
                )}
                <div className="grid gap-4 sm:grid-cols-2">
                  {field(
                    "taxProfileName",
                    `${t("taxProfileName")} (${t("optional")})`,
                    textInput("taxProfileName", { maxLength: 80 })
                  )}
                  {field(
                    "taxId",
                    `${t("taxId")} (${t("optional")})`,
                    textInput("taxId", { maxLength: 32, autoCapitalize: "characters", className: "min-h-11 tabular-nums" }, true),
                    t("taxIdHint")
                  )}
                </div>
                <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 cursor-pointer accent-[hsl(var(--tenant-accent))]"
                    checked={values.pricesIncludeTax}
                    onChange={(e) => set("pricesIncludeTax", e.target.checked)}
                  />
                  {t("pricesIncludeTax")}
                </label>
              </>
            ) : null}

            {step === 2 ? (
              <>
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">{t("locationType")}</legend>
                  <div className="grid grid-cols-2 gap-2">
                    {(["warehouse", "store"] as const).map((type) => (
                      <label
                        key={type}
                        className={cn(
                          "flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm transition-colors",
                          values.locationType === type && "border-foreground"
                        )}
                      >
                        <input
                          type="radio"
                          name="locationType"
                          value={type}
                          className="cursor-pointer accent-[hsl(var(--tenant-accent))]"
                          checked={values.locationType === type}
                          onChange={() => set("locationType", type)}
                        />
                        {t(type)}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className="grid gap-4 sm:grid-cols-2">
                  {field(
                    "locationCode",
                    t("locationCode"),
                    textInput(
                      "locationCode",
                      { maxLength: 20, autoCapitalize: "characters", className: "min-h-11 font-mono tabular-nums uppercase" },
                      true
                    ),
                    t("locationCodeHint")
                  )}
                  {field("locationName", t("locationName"), textInput("locationName", { maxLength: 80 }))}
                  {field(
                    "locationCity",
                    `${t("city")} (${t("optional")})`,
                    textInput("locationCity", { maxLength: 100, autoComplete: "address-level2" })
                  )}
                  {field(
                    "locationPostalCode",
                    `${t("postalCode")} (${t("optional")})`,
                    textInput("locationPostalCode", { maxLength: 20, autoComplete: "postal-code", className: "min-h-11 tabular-nums" })
                  )}
                </div>
              </>
            ) : null}

            {step === 3 ? (
              <>
                <p className="text-sm text-muted-foreground">{t("channelIntro")}</p>
                <fieldset className="space-y-2">
                  <legend className="sr-only">{t("step4")}</legend>
                  {(
                    [
                      ["sandbox", t("sandboxTitle"), t("sandboxBody")],
                      ["skip", t("skipTitle"), t("skipBody")],
                    ] as const
                  ).map(([mode, title, body]) => (
                    <label
                      key={mode}
                      className={cn(
                        "flex cursor-pointer gap-3 rounded-md border p-3 transition-colors",
                        values.channelMode === mode && "border-foreground"
                      )}
                    >
                      <input
                        type="radio"
                        name="channelMode"
                        value={mode}
                        className="mt-1 cursor-pointer accent-[hsl(var(--tenant-accent))]"
                        checked={values.channelMode === mode}
                        onChange={() => set("channelMode", mode)}
                      />
                      <span className="space-y-0.5">
                        <span className="block text-sm font-medium">{title}</span>
                        <span className="block text-xs text-muted-foreground">{body}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
                <dl className="grid grid-cols-1 gap-x-4 gap-y-2 rounded-md border p-3 text-sm sm:grid-cols-[auto_1fr]">
                  <dt className="text-muted-foreground">{t("reviewBusiness")}</dt>
                  <dd className="min-w-0 break-words">{values.businessName}</dd>
                  <dt className="text-muted-foreground">{t("reviewRegion")}</dt>
                  <dd className="tabular-nums">
                    {countryNames[values.countryCode]} · {values.baseCurrency} · {values.timezone} ·{" "}
                    {values.weightUnit}/{values.dimensionUnit}
                  </dd>
                  <dt className="text-muted-foreground">{t("reviewLocation")}</dt>
                  <dd className="min-w-0 break-words">
                    <span className="font-mono tabular-nums">{values.locationCode.toUpperCase()}</span> · {values.locationName}
                  </dd>
                  <dt className="text-muted-foreground">{t("reviewChannel")}</dt>
                  <dd>{values.channelMode === "sandbox" ? t("sandboxShort") : t("skipShort")}</dd>
                </dl>
                <p className="text-xs text-muted-foreground">{t("trialNote")}</p>
              </>
            ) : null}
          </CardContent>
          <CardFooter className="flex justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={step === 0 || pending}
              onClick={() => goToStep(Math.max(step - 1, 0))}
            >
              {t("back")}
            </Button>
            <Button type="submit" className="min-h-11 cursor-pointer" disabled={pending}>
              {step < STEP_KEYS.length - 1 ? (
                t("continue")
              ) : pending ? (
                t("finishing")
              ) : (
                <>
                  <Check className="size-4" aria-hidden="true" />
                  {t("finish")}
                </>
              )}
            </Button>
          </CardFooter>
        </form>
      </Card>
    </div>
  );
}
