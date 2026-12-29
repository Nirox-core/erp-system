"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";

import {
  recoverMfaWithCodeAction,
  sendEmailOtpAction,
  verifyEmailOtpAction,
  verifyMfaChallengeAction,
} from "@/app/(auth)/mfa-actions";
import { CodeField, FailureAlert, Field, SubmitButton } from "@/components/account/form-parts";
import { text, useAccountForm, useActionFailureText } from "@/components/account/use-account-form";
import { Button } from "@/components/ui/button";
import type { ActionFailure } from "@/lib/db/errors";

type SendMeta = { maskedEmail: string; expiresAt: string; resendAvailableAt: string };

declare global {
  interface Window {
    __omsMfaEmailOtpSendKeys?: Set<string>;
  }
}

function emailOtpAutoSendKey(sessionKey: string | null): string {
  return sessionKey ?? "no-session";
}

function consumeEmailOtpAutoSendKey(sessionKey: string | null) {
  if (typeof window === "undefined") return;
  const key = emailOtpAutoSendKey(sessionKey);
  window.__omsMfaEmailOtpSendKeys?.delete(key);
}

/** `next` was checked on the server. */
export function MfaChallenge({
  next,
  totpFactorId,
  maskedEmail,
  initialSend,
  otpSessionKey,
}: {
  next: string | null;
  totpFactorId: string | null;
  maskedEmail: string | null;
  initialSend: SendMeta | null;
  /** Supabase auth session id — scopes auto-send so a new sign-in still sends after sign-out. */
  otpSessionKey: string | null;
}) {
  const t = useTranslations("account.challenge");
  const [mode, setMode] = useState<"email" | "totp" | "recovery">("email");
  const [sendMeta, setSendMeta] = useState<SendMeta | null>(initialSend);
  const [sendFailure, setSendFailure] = useState<ActionFailure | null>(null);
  const [resendAt, setResendAt] = useState<number | null>(initialSend ? Date.parse(initialSend.resendAvailableAt) : null);
  const requestSend = useCallback(async () => {
    setSendFailure(null);
    const result = await sendEmailOtpAction();
    if (!result.ok) {
      setSendFailure(result);
      return;
    }
    setSendMeta(result.data);
    setResendAt(Date.parse(result.data.resendAvailableAt));
  }, []);

  useEffect(() => {
    if (initialSend || typeof window === "undefined") return;
    const sendKey = emailOtpAutoSendKey(otpSessionKey);
    if (!window.__omsMfaEmailOtpSendKeys) window.__omsMfaEmailOtpSendKeys = new Set();
    if (window.__omsMfaEmailOtpSendKeys.has(sendKey)) return;
    window.__omsMfaEmailOtpSendKeys.add(sendKey);
    void requestSend();
  }, [initialSend, requestSend, otpSessionKey]);

  const emailLabel = sendMeta?.maskedEmail ?? maskedEmail;

  return (
    <div className="space-y-4">
      {mode === "recovery" && totpFactorId ? (
        <RecoveryForm
          onBack={() => setMode("email")}
          next={next}
        />
      ) : mode === "totp" && totpFactorId ? (
        <TotpForm factorId={totpFactorId} next={next} onBack={() => setMode("email")} />
      ) : (
        <EmailForm
          next={next}
          maskedEmail={emailLabel}
          resendAt={resendAt}
          sendFailure={sendFailure}
          otpSessionKey={otpSessionKey}
          onResend={() => void requestSend()}
        />
      )}
      {totpFactorId ? (
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-11 w-full cursor-pointer whitespace-normal"
          onClick={() => setMode(mode === "recovery" ? "email" : mode === "totp" ? "email" : "totp")}
        >
          {mode === "totp" ? t("useEmail") : mode === "recovery" ? t("useEmail") : t("useApp")}
        </Button>
      ) : null}
      {totpFactorId && mode !== "recovery" ? (
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 h-auto w-full cursor-pointer underline-offset-4 hover:underline"
          onClick={() => setMode("recovery")}
        >
          {t("useRecovery")}
        </Button>
      ) : null}
    </div>
  );
}

function EmailForm({
  next,
  maskedEmail,
  resendAt,
  sendFailure,
  otpSessionKey,
  onResend,
}: {
  next: string | null;
  maskedEmail: string | null;
  resendAt: number | null;
  sendFailure: ActionFailure | null;
  otpSessionKey: string | null;
  onResend: () => void;
}) {
  const t = useTranslations("account.challenge");
  const router = useRouter();
  const actionFailureText = useActionFailureText();
  const [seconds, setSeconds] = useState(0);
  const { pending, failure, formProps } = useAccountForm(async (data, form) => {
    const result = await verifyEmailOtpAction(text(data, "code"));
    if (result.ok) {
      consumeEmailOtpAutoSendKey(otpSessionKey);
      router.replace(next ?? "/dashboard");
      return null;
    }
    if (result.error === "mfa_state_changed" || result.error === "session_invalid") router.refresh();
    form?.reset();
    return result;
  });

  useEffect(() => {
    if (!resendAt) return;
    const tick = () => setSeconds(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [resendAt]);

  const combinedFailure = failure ?? (sendFailure ? actionFailureText(sendFailure) : null);

  return (
    <form {...formProps} className="space-y-4">
      {maskedEmail ? <p className="text-sm text-muted-foreground">{t("emailSent", { email: maskedEmail })}</p> : null}
      <FailureAlert failure={combinedFailure} />
      {!maskedEmail && sendFailure ? (
        <Button type="button" className="min-h-11 w-full cursor-pointer" onClick={onResend}>
          {t("sendCode")}
        </Button>
      ) : null}
      <fieldset disabled={pending} className="space-y-4">
        <CodeField failure={failure} autoFocus />
        <SubmitButton pending={pending} label={t("verifyCode")} pendingLabel={t("submitting")} className="w-full" />
        <Button
          type="button"
          variant="outline"
          className="min-h-11 w-full cursor-pointer tabular-nums"
          disabled={seconds > 0}
          onClick={onResend}
        >
          {seconds > 0 ? t("resendIn", { seconds }) : t("resendCode")}
        </Button>
      </fieldset>
    </form>
  );
}

function TotpForm({ factorId, next, onBack }: { factorId: string; next: string | null; onBack: () => void }) {
  const t = useTranslations("account.challenge");
  const router = useRouter();
  const { pending, failure, formProps } = useAccountForm(async (data, form) => {
    const result = await verifyMfaChallengeAction(factorId, text(data, "code"));
    if (result.ok) {
      router.replace(next ?? "/dashboard");
      return null;
    }
    if (result.error === "mfa_state_changed" || result.error === "session_invalid") router.refresh();
    form?.reset();
    return result;
  });
  return (
    <form {...formProps} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("subtitleTotp")}</p>
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <CodeField failure={failure} autoFocus />
        <SubmitButton pending={pending} label={t("submit")} pendingLabel={t("submitting")} className="w-full" />
        <Button type="button" variant="ghost" className="min-h-11 w-full cursor-pointer" onClick={onBack}>
          {t("useEmail")}
        </Button>
      </fieldset>
    </form>
  );
}

function RecoveryForm({ next, onBack }: { next: string | null; onBack: () => void }) {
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
        <Button type="button" variant="ghost" className="min-h-11 w-full cursor-pointer" onClick={onBack}>
          {t("useEmail")}
        </Button>
      </fieldset>
      <p className="text-xs text-muted-foreground">{t("bothLost")}</p>
    </form>
  );
}