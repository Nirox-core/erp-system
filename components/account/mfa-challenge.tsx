"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { recoverMfaWithCodeAction, verifyMfaChallengeAction } from "@/app/(auth)/mfa-actions";
import { CodeField, FailureAlert, Field, SubmitButton } from "@/components/account/form-parts";
import { text, useAccountForm } from "@/components/account/use-account-form";
import { Button } from "@/components/ui/button";

/** `next` was checked on the server. */
export function MfaChallenge({ factorId, next }: { factorId: string; next: string | null }) {
  const t = useTranslations("account.challenge");
  const [recovery, setRecovery] = useState(false);
  return (
    <div className="space-y-4">
      {recovery ? <RecoveryForm next={next} /> : <CodeForm factorId={factorId} next={next} />}
      <Button type="button" variant="ghost" className="h-auto min-h-11 w-full cursor-pointer whitespace-normal" onClick={() => setRecovery((v) => !v)}>
        {recovery ? t("useApp") : t("useRecovery")}
      </Button>
    </div>
  );
}

function CodeForm({ factorId, next }: { factorId: string; next: string | null }) {
  const t = useTranslations("account.challenge");
  const router = useRouter();
  const { pending, failure, formProps } = useAccountForm(async (data, form) => {
    const result = await verifyMfaChallengeAction(factorId, text(data, "code"));
    if (result.ok) {
      router.replace(next ?? "/dashboard");
      return null;
    }
    // Done in another tab, or the app was replaced meanwhile: the page finds out where to go.
    if (result.error === "mfa_state_changed" || result.error === "session_invalid") router.refresh();
    form?.reset();
    return result;
  });
  return (
    <form {...formProps} className="space-y-4">
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <CodeField failure={failure} autoFocus />
        <SubmitButton pending={pending} label={t("submit")} pendingLabel={t("submitting")} className="w-full" />
      </fieldset>
    </form>
  );
}

function RecoveryForm({ next }: { next: string | null }) {
  const t = useTranslations("account.challenge");
  const router = useRouter();
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await recoverMfaWithCodeAction(text(data, "recoveryCode"));
    if (result.ok) {
      router.replace(next ? `${result.data.next}?${new URLSearchParams({ next })}` : result.data.next);
      return null;
    }
    if (["mfa_state_changed", "session_invalid", "recovery_needs_password"].includes(result.error)) router.refresh();
    return result;
  });
  return (
    <form {...formProps} className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-medium">{t("recoveryTitle")}</h2>
        <p className="text-sm text-muted-foreground">{t("recoverySubtitle")}</p>
      </div>
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <Field
          name="recoveryCode"
          label={t("recoveryLabel")}
          hint={t("recoveryNote")}
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
          maxLength={40}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          failure={failure}
          className="font-mono tabular-nums"
        />
        <SubmitButton pending={pending} label={t("recoverySubmit")} pendingLabel={t("submitting")} className="w-full" />
      </fieldset>
      <p className="text-xs text-muted-foreground">{t("bothLost")}</p>
    </form>
  );
}
