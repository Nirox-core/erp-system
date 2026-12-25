"use client";

import { CheckCircle2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { signOutAction } from "@/app/(auth)/actions";
import { changePasswordAction, completePasswordResetAction, requestPasswordResetAction } from "@/app/(auth)/password-actions";
import { AuthCard, SignOutFooter } from "@/components/account/auth-card";
import { CurrentPasswordField, FailureAlert, Field, NewPasswordFields, PendingButton, StepText, SubmitButton } from "@/components/account/form-parts";
import { text, useAccountForm } from "@/components/account/use-account-form";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export function ForgotPassword({ linkInvalid }: { linkInvalid: boolean }) {
  const t = useTranslations("account.forgot");
  const tAuth = useTranslations("auth");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [requested, setRequested] = useState(false);
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const email = text(data, "email").trim();
    const result = await requestPasswordResetAction(email);
    if (!result.ok) return result.error === "invalid_input" ? { ...result, ok: false, fieldErrors: { email: ["email_invalid"] } } : { ok: false, error: result.error };
    setSentTo(email);
    setRequested(true);
    return null;
  });
  const back = (
    <p className="text-center text-sm">
      <Link href="/sign-in" className="inline-flex min-h-11 items-center font-medium underline-offset-4 hover:underline">
        {t("back")}
      </Link>
    </p>
  );
  if (sentTo) {
    return (
      <AuthCard title={t("sentTitle")}>
        <StepText className="break-words text-sm">{t("sent", { email: sentTo })}</StepText>
        <Button type="button" variant="outline" className="min-h-11 w-full cursor-pointer" onClick={() => setSentTo(null)}>
          {t("again")}
        </Button>
        {back}
      </AuthCard>
    );
  }
  return (
    <AuthCard title={t("title")} subtitle={t("subtitle")}>
      {linkInvalid && !requested ? (
        <Alert variant="destructive" className="space-y-1">
          <p className="font-medium">{t("linkInvalidTitle")}</p>
          <p>{t("linkInvalid")}</p>
        </Alert>
      ) : null}
      <form {...formProps} className="space-y-4">
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <Field name="email" label={tAuth("email")} type="email" inputMode="email" autoComplete="email" maxLength={254} autoFocus={requested} failure={failure} />
        <SubmitButton pending={pending} label={t("submit")} pendingLabel={t("submitting")} className="w-full" />
      </fieldset>
      </form>
      {back}
    </AuthCard>
  );
}

export function ResetPassword({ email }: { email: string }) {
  const t = useTranslations("account.reset");
  const [done, setDone] = useState(false);
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await completePasswordResetAction(text(data, "newPassword"), text(data, "confirmPassword"));
    if (!result.ok) return result;
    setDone(true);
    return null;
  });
  if (done) {
    return (
      <AuthCard title={t("doneTitle")}>
        <StepText className="flex gap-2 text-sm">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
          <span>{t("done")}</span>
        </StepText>
        {/* Ends the session of the emailed link as well, so the new password is used at once. */}
        <form action={signOutAction}>
          <PendingButton label={t("signIn")} className="w-full" />
        </form>
      </AuthCard>
    );
  }
  return (
    <AuthCard title={t("title")} subtitle={t("subtitleFor", { email })}>
    <form {...formProps} className="space-y-4">
      <FailureAlert failure={failure}>
        {failure?.code === "recovery_link_invalid" ? (
          <Link href="/forgot-password" className="inline-flex min-h-11 items-center font-medium underline underline-offset-4">
            {t("newLink")}
          </Link>
        ) : null}
      </FailureAlert>
      <fieldset disabled={pending} className="space-y-4">
        <NewPasswordFields failure={failure} />
        <SubmitButton pending={pending} label={t("submit")} pendingLabel={t("submitting")} className="w-full" />
      </fieldset>
    </form>
    <SignOutFooter />
    </AuthCard>
  );
}

export function ChangePasswordForm({ email }: { email: string }) {
  const t = useTranslations("account.security");
  // A new number empties the fields after a success.
  const [changes, setChanges] = useState(0);
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await changePasswordAction(text(data, "currentPassword"), text(data, "newPassword"), text(data, "confirmPassword"));
    if (!result.ok) return result;
    setChanges((n) => n + 1);
    return null;
  });
  return (
    <form {...formProps} className="max-w-sm space-y-4">
      {changes > 0 && !failure && !pending ? (
        <Alert variant="success">
          <StepText key={changes}>{t("passwordDone")}</StepText>
        </Alert>
      ) : null}
      <FailureAlert failure={failure} />
      <fieldset key={changes} disabled={pending} className="space-y-4">
        {/* Tells password managers which login this belongs to. */}
        <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
        <CurrentPasswordField failure={failure} />
        <NewPasswordFields failure={failure} />
        <SubmitButton pending={pending} label={t("passwordSubmit")} pendingLabel={t("passwordSubmitting")} />
      </fieldset>
    </form>
  );
}
