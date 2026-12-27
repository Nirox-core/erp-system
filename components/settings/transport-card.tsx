"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { createDefaultTransportServiceAction, saveTransportSettingsAction } from "@/app/(dashboard)/settings/actions";
import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { transportSettingsSchema, type TransportSettingsDTO } from "@/lib/tax/transport-schemas";

import { useTaxStamp } from "./tax-stamp";

/** Which Service item new bills charge transport with. */
export function TransportCard({ initial, canEdit, india }: { initial: TransportSettingsDTO; canEdit: boolean; india: boolean }) {
  const t = useTranslations("settings.transport");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const stamp = useTaxStamp();
  const [productId, setProductId] = useState(initial.defaultService?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const fields = useFormErrors({ groupKey: "transport-settings" });

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    const sent = stamp.current(initial.updatedAt);
    const input = { productId: productId || null, expectedUpdatedAt: sent };
    if (!fields.validate(transportSettingsSchema, input)) return;
    startTransition(async () => {
      const result = await saveTransportSettingsAction(input);
      if (!result.ok) return setError(fields.report(result));
      stamp.saved(sent, result.data.updatedAt);
      fields.saved(t("saved"));
      router.refresh();
    });
  }

  function create() {
    setError(null);
    const sent = stamp.current(initial.updatedAt);
    startTransition(async () => {
      const result = await createDefaultTransportServiceAction({ expectedUpdatedAt: sent });
      if (!result.ok) return setError(fields.report(result));
      stamp.saved(sent, result.data.updatedAt);
      setProductId(result.data.productId);
      fields.saved(t("created", { sku: result.data.sku }));
      router.refresh();
    });
  }

  return (
    <section aria-labelledby="transport-title" className="space-y-3 rounded-md border p-4">
      <div className="space-y-1">
        <h2 id="transport-title" className="text-sm font-medium">
          {t("title")}
        </h2>
        <p className="text-xs text-muted-foreground">{t("hint")}</p>
      </div>
      {canEdit ? null : <p className="text-sm text-muted-foreground">{t("readOnly")}</p>}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <ErrorForm form={fields} onSubmit={onSubmit} noValidate>
        <fieldset disabled={!canEdit || pending} className="min-w-0 space-y-3">
          <div className="max-w-md space-y-1.5">
            <Label htmlFor="transport-item">{t("item")}</Label>
            <NativeSelect id="transport-item" data-field="productId" className="min-h-11" value={productId} onChange={(e) => setProductId(e.target.value)}>
              <option value="">{t("none")}</option>
              {initial.services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.sku})
                </option>
              ))}
            </NativeSelect>
          </div>
          {canEdit ? (
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="min-h-11">
                {pending ? tCommon("saving") : t("save")}
              </Button>
              {initial.defaultService ? null : (
                <Button type="button" variant="outline" className="min-h-11" onClick={create}>
                  {t("create")}
                </Button>
              )}
            </div>
          ) : null}
          {canEdit && !initial.defaultService ? <p className="text-xs text-muted-foreground">{t(india ? "createHintIndia" : "createHint")}</p> : null}
        </fieldset>
      </ErrorForm>
    </section>
  );
}
