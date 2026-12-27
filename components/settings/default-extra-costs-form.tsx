"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { saveTenantDefaultExtraCostsAction } from "@/app/(dashboard)/catalog/actions";
import { extraCostPayload, ExtraCostsEditor, toExtraCostRows } from "@/components/catalog/extra-costs-editor";
import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { useActionCall } from "@/components/settings/use-action-call";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { DefaultExtraCostsDTO } from "@/lib/catalog/dto";
import { defaultExtraCostsSchema } from "@/lib/catalog/schemas";

/** Admins and operations managers. Keyed by the saved version (KeepTyped), so a reload after a save starts from what is stored. */
export function DefaultExtraCostsForm({ initial }: { initial: DefaultExtraCostsDTO }) {
  const t = useTranslations("catalog.defaultExtraCosts");
  const tCatalog = useTranslations("catalog");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [rows, setRows] = useState(() => toExtraCostRows(initial.lines));
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const call = useActionCall(setError);
  const form = useFormErrors({
    groupKey: "default-extra-costs",
    labels: {
      lines: tCatalog("fieldExtraCosts"),
      "lines.*.label": tCatalog("fieldExtraCostLabel"),
      "lines.*.basis": tCatalog("fieldExtraCostBasis"),
      "lines.*.value": tCatalog("fieldExtraCostValue"),
    },
  });

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const lines = extraCostPayload(rows);
    if (!form.validate(defaultExtraCostsSchema, { lines, expectedUpdatedAt: initial.updatedAt })) return;
    startTransition(async () => {
      const result = await call(() => saveTenantDefaultExtraCostsAction(lines, initial.updatedAt));
      if (!result) return;
      if (!result.ok) return setError(form.fail(result));
      form.saved();
      router.refresh();
    });
  }

  return (
    <ErrorForm form={form} onSubmit={onSubmit} className="space-y-4">
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="min-w-0 space-y-4">
        <ExtraCostsEditor rows={rows} onChange={setRows} form={form} path="lines" baseLabel={t("percent")} />
        <p className="text-xs text-muted-foreground">{t("onlyNew")}</p>
        <Button type="submit" className="min-h-11 cursor-pointer">
          {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {pending ? tCommon("saving") : t("save")}
        </Button>
      </fieldset>
    </ErrorForm>
  );
}
