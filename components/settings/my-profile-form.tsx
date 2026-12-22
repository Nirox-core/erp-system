"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { updateMyProfileAction } from "@/app/(dashboard)/settings/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { MyProfileDTO } from "@/lib/tenant/queries";

export function MyProfileForm({ initial }: { initial: MyProfileDTO }) {
  const t = useTranslations("settings.myProfile");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const [fullName, setFullName] = useState(initial.fullName ?? "");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const res = await updateMyProfileAction({ fullName });
      if (!res.ok) {
        setError(message(res));
        return;
      }
      setSuccess(tCommon("saved"));
    });
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {success ? <Alert variant="success">{success}</Alert> : null}
      <fieldset disabled={pending} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="mp-email">{t("email")}</Label>
          <Input id="mp-email" value={initial.email} readOnly className="min-h-11 bg-muted" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mp-name">{t("fullName")}</Label>
          <Input
            id="mp-name"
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
    </form>
  );
}