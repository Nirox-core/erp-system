"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { disableMfaAction, regenerateRecoveryCodesAction } from "@/app/(auth)/mfa-actions";
import { EnrollAuthenticator } from "@/components/account/enroll-authenticator";
import { CodeField, CurrentPasswordField, FailureAlert, SubmitButton } from "@/components/account/form-parts";
import { RecoveryCodes } from "@/components/account/recovery-codes";
import { text, useAccountForm } from "@/components/account/use-account-form";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

/** From here on the card asks for new codes. */
const RECOVERY_CODES_LOW = 3;

export type TwoStepView = {
  enrolled: boolean;
  roleRequired: boolean;
  /** Dates are formatted on the server, so the browser cannot disagree. */
  factors: { id: string; name: string | null; connectedOn: string }[];
  recoveryCodesLeft: number | null;
};

type Mode = "setup" | "replace" | "codes" | "disable";

/**
 * `view` is null when it could not be read. The card stays mounted then: a refresh that fails must not take away recovery
 * codes that are on the screen.
 */
export function TwoStepCard({ view, email }: { view: TwoStepView | null; email: string }) {
  const t = useTranslations("account.security");
  const tCommon = useTranslations("common");
  const tCodes = useTranslations("account.codes");
  const router = useRouter();
  const [mode, setMode] = useState<Mode | null>(null);
  // While new codes are on the screen the only way out is the tick below them.
  const [codesShown, setCodesShown] = useState(false);
  const [justDisabled, setJustDisabled] = useState(false);

  const summary = useRef<HTMLDivElement>(null);
  const [closed, setClosed] = useState(0);
  useEffect(() => {
    if (closed > 0) summary.current?.focus();
  }, [closed]);

  function close() {
    setClosed((n) => n + 1);
    setMode(null);
    setCodesShown(false);
    router.refresh();
  }
  function open(next: Mode) {
    setJustDisabled(false);
    setMode(next);
  }

  if (mode) {
    return (
      <div className="max-w-sm space-y-4">
        {mode === "setup" || mode === "replace" ? (
          <EnrollAuthenticator enrolled={mode === "replace"} email={email} doneLabel={tCodes("done")} onDone={close} onCodes={() => setCodesShown(true)} focusStart />
        ) : null}
        {mode === "codes" ? <Regenerate email={email} onCodes={() => setCodesShown(true)} onDone={close} /> : null}
        {mode === "disable" ? (
          <Disable
            onDone={() => {
              setJustDisabled(true);
              close();
            }}
          />
        ) : null}
        {codesShown ? null : (
          <Button type="button" variant="ghost" className="min-h-11 w-full cursor-pointer" onClick={close}>
            {tCommon("cancel")}
          </Button>
        )}
      </div>
    );
  }

  if (!view) return <Alert variant="destructive">{t("unavailable")}</Alert>;
  const left = view.recoveryCodesLeft;
  return (
    <div ref={summary} tabIndex={-1} className="space-y-4 outline-none">
      <div className="flex flex-wrap gap-2">
        <StatusBadge tone={view.enrolled ? "success" : "neutral"}>{view.enrolled ? t("on") : t("off")}</StatusBadge>
        {view.roleRequired ? <StatusBadge tone="info">{t("required")}</StatusBadge> : null}
      </div>
      {justDisabled ? <Alert variant="success">{t("disabled")}</Alert> : null}
      {view.enrolled ? (
        <>
          <dl className="divide-y rounded-md border text-sm">
            {view.factors.map((factor) => (
              <div key={factor.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-3 py-2.5">
                <dt className="min-w-0 break-words">{factor.name ?? t("appName")}</dt>
                <dd className="text-muted-foreground tabular-nums">{t("connected", { date: factor.connectedOn })}</dd>
              </div>
            ))}
            {left !== null ? (
              <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-3 py-2.5">
                <dt>{t("codesLeft")}</dt>
                <dd className="text-muted-foreground tabular-nums">{t("codesCount", { count: left })}</dd>
              </div>
            ) : null}
          </dl>
          {left !== null && left <= RECOVERY_CODES_LOW ? (
            <Alert className="border-amber-600/40 tabular-nums text-amber-800 dark:text-amber-300">{t("codesLow", { count: left })}</Alert>
          ) : null}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => open("replace")}>
              {t("replace")}
            </Button>
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => open("codes")}>
              {t("regenerate")}
            </Button>
            {view.roleRequired ? null : (
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer text-destructive" onClick={() => open("disable")}>
                {t("disable")}
              </Button>
            )}
          </div>
          {view.roleRequired ? <p className="text-sm text-muted-foreground">{t("enforced")}</p> : null}
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{t("offBody")}</p>
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => open("setup")}>
            {t("setUp")}
          </Button>
        </>
      )}
    </div>
  );
}

function Regenerate({ email, onCodes, onDone }: { email: string; onCodes: () => void; onDone: () => void }) {
  const t = useTranslations("account.security");
  const tCodes = useTranslations("account.codes");
  const [codes, setCodes] = useState<string[] | null>(null);
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await regenerateRecoveryCodesAction(text(data, "code"));
    if (!result.ok) return result;
    setCodes(result.data.recoveryCodes);
    onCodes();
    return null;
  });
  if (codes) return <RecoveryCodes codes={codes} email={email} doneLabel={tCodes("done")} onDone={onDone} />;
  return (
    <form {...formProps} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("regenerateBody")}</p>
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <CodeField failure={failure} autoFocus />
        <SubmitButton pending={pending} label={t("regenerateSubmit")} pendingLabel={t("regenerating")} className="w-full" />
      </fieldset>
    </form>
  );
}

function Disable({ onDone }: { onDone: () => void }) {
  const t = useTranslations("account.security");
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await disableMfaAction(text(data, "currentPassword"), text(data, "code"));
    if (!result.ok) return result;
    onDone();
    return null;
  });
  return (
    <form {...formProps} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("disableBody")}</p>
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <CurrentPasswordField failure={failure} autoFocus />
        <CodeField failure={failure} />
        <SubmitButton pending={pending} variant="destructive" label={t("disableSubmit")} pendingLabel={t("disabling")} className="w-full" />
      </fieldset>
    </form>
  );
}
