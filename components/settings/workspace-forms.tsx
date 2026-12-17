"use client";

import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { addLocationAction, updateBrandingAction } from "@/app/(dashboard)/settings/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";

const LOGO_MAX_BYTES = 512 * 1024;
const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"];

type Branding = {
  name: string;
  accentColor: string;
  invoiceFooter: string;
  quoteFooter: string;
  logoUrl: string | null;
};

function Feedback({ error, success }: { error: string | null; success: string | null }) {
  if (error) return <Alert variant="destructive">{error}</Alert>;
  if (success) return <Alert variant="success">{success}</Alert>;
  return null;
}

export function BrandingForm({ initial, canEdit }: { initial: Branding; canEdit: boolean }) {
  const t = useTranslations("settings");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const [accent, setAccent] = useState(initial.accentColor);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);

  function checkLogo(file: File | undefined) {
    setLogoError(null);
    if (!file) return;
    if (!LOGO_TYPES.includes(file.type)) setLogoError(t("logoUnsupported"));
    else if (file.size > LOGO_MAX_BYTES) setLogoError(t("logoTooLarge"));
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (logoError) return;
    const data = new FormData(e.currentTarget);
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const result = await updateBrandingAction(data);
      if (result.ok) {
        setSuccess(tCommon("saved"));
        const file = formRef.current?.querySelector<HTMLInputElement>('input[type="file"]');
        if (file) file.value = "";
        return;
      }
      const logoIssue = result.fieldErrors?.logo?.[0];
      if (logoIssue === "too_large") setLogoError(t("logoTooLarge"));
      else if (logoIssue === "unsupported_type") setLogoError(t("logoUnsupported"));
      setError(message(result));
    });
  }

  return (
    <form ref={formRef} onSubmit={onSubmit} className="space-y-4" noValidate>
      <Feedback error={error} success={success} />
      {!canEdit ? <p className="text-sm text-muted-foreground">{t("readOnly")}</p> : null}
      <fieldset disabled={!canEdit || pending} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
          <div className="space-y-1.5">
            <Label htmlFor="ws-name">{t("name")}</Label>
            <Input id="ws-name" name="name" defaultValue={initial.name} minLength={2} maxLength={120} required className="min-h-11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ws-accent">{t("accentColor")}</Label>
            <div className="flex items-center gap-2">
              <input
                id="ws-accent"
                name="accentColor"
                type="color"
                value={accent}
                onChange={(e) => setAccent(e.target.value)}
                aria-describedby="ws-accent-hint"
                className="h-11 w-14 cursor-pointer rounded-md border bg-background p-1"
              />
              <span className="font-mono text-xs tabular-nums text-muted-foreground">{accent.toUpperCase()}</span>
            </div>
          </div>
        </div>
        <p id="ws-accent-hint" className="-mt-2 text-xs text-muted-foreground">
          {t("accentHint")}
        </p>

        <div className="space-y-1.5">
          <Label htmlFor="ws-logo">{t("logo")}</Label>
          <div className="flex flex-wrap items-center gap-4">
            <span className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted">
              {initial.logoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL; next/image would cache it
                <img src={initial.logoUrl} alt="" className="size-full object-contain" />
              ) : (
                <span className="px-1 text-center text-[10px] leading-tight text-muted-foreground">{t("noLogo")}</span>
              )}
            </span>
            <Input
              id="ws-logo"
              name="logo"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => checkLogo(e.target.files?.[0])}
              aria-describedby="ws-logo-hint ws-logo-error"
              aria-invalid={Boolean(logoError) || undefined}
              className="min-h-11 max-w-xs cursor-pointer py-2"
            />
          </div>
          <p id="ws-logo-hint" className="text-xs text-muted-foreground">
            {t("logoHint")}
          </p>
          {logoError ? (
            <p id="ws-logo-error" className="text-xs text-destructive" role="alert">
              {logoError}
            </p>
          ) : null}
          {initial.logoUrl ? (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" name="removeLogo" className="size-4 cursor-pointer" />
              {t("removeLogo")}
            </label>
          ) : null}
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="ws-invoice-footer">{t("invoiceFooter")}</Label>
            <Textarea id="ws-invoice-footer" name="invoiceFooter" defaultValue={initial.invoiceFooter} maxLength={1000} rows={3} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ws-quote-footer">{t("quoteFooter")}</Label>
            <Textarea id="ws-quote-footer" name="quoteFooter" defaultValue={initial.quoteFooter} maxLength={1000} rows={3} />
          </div>
        </div>
      </fieldset>
      {canEdit ? (
        <div className="flex justify-end">
          <Button type="submit" className="min-h-11 cursor-pointer" disabled={pending || Boolean(logoError)}>
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
        </div>
      ) : null}
    </form>
  );
}

export function AddLocationForm() {
  const t = useTranslations("settings");
  const tOnb = useTranslations("onboarding");
  const message = useActionMessage();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const result = await addLocationAction({
        code: String(data.get("code") ?? ""),
        name: String(data.get("name") ?? ""),
        type: data.get("type") === "store" ? "store" : "warehouse",
        city: String(data.get("city") ?? ""),
      });
      if (result.ok) {
        form.reset();
        setSuccess(t("locationAdded"));
      } else {
        setError(message(result));
      }
    });
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      <Feedback error={error} success={success} />
      <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[8rem_1fr_9rem_1fr_auto] lg:items-end">
        <div className="space-y-1.5">
          <Label htmlFor="loc-code">{t("code")}</Label>
          <Input
            id="loc-code"
            name="code"
            required
            maxLength={20}
            autoCapitalize="characters"
            placeholder="WH-02"
            className="min-h-11 font-mono uppercase tabular-nums"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="loc-name">{tOnb("locationName")}</Label>
          <Input id="loc-name" name="name" required minLength={2} maxLength={80} className="min-h-11" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="loc-type">{t("type")}</Label>
          <NativeSelect id="loc-type" name="type" defaultValue="warehouse" className="min-h-11">
            <option value="warehouse">{tOnb("warehouse")}</option>
            <option value="store">{tOnb("store")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="loc-city">{tOnb("city")}</Label>
          <Input id="loc-city" name="city" maxLength={100} className="min-h-11" />
        </div>
        <Button type="submit" className="min-h-11 cursor-pointer">
          {pending ? t("adding") : t("addLocation")}
        </Button>
      </fieldset>
    </form>
  );
}
