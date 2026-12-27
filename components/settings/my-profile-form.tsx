"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { myProfileUpdateSchema } from "@/lib/tenant/business-profile";
import { updateMyProfileAction } from "@/app/(dashboard)/settings/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { MyProfileDTO } from "@/lib/tenant/queries";

export function MyProfileForm({ initial }: { initial: MyProfileDTO }) {
  const t = useTranslations("settings.myProfile");
  const tCommon = useTranslations("common");
  const [fullName, setFullName] = useState(initial.fullName ?? "");
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "my-profile" });
  const [pending, startTransition] = useTransition();

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const input = { fullName };
    if (!fields.validate(myProfileUpdateSchema, input)) return;
    startTransition(async () => {
      const res = await updateMyProfileAction(input);
      if (!res.ok) {
        setError(fields.report(res));
        return;
      }
      fields.saved();
    });
  }

  return (
    <ErrorForm form={fields} onSubmit={onSubmit} className="space-y-4" noValidate>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="mp-email">{t("email")}</Label>
          <Input id="mp-email" value={initial.email} readOnly className="min-h-11 bg-muted" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mp-name">{t("fullName")}</Label>
          <Input
            id="mp-name"
            name="fullName"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            required
            minLength={1}
            maxLength={120}
            className="min-h-11"
            autoComplete="name"
          />
        </div>
        <Button type="submit" className="min-h-11 cursor-pointer">
          {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {pending ? tCommon("saving") : tCommon("save")}
        </Button>
      </fieldset>
    </ErrorForm>
  );
}