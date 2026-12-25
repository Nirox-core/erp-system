"use client";

import { Copy } from "lucide-react";
import Image from "next/image";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { startMfaEnrollAction, verifyMfaEnrollAction, type MfaEnrollment } from "@/app/(auth)/mfa-actions";
import { CodeField, CurrentPasswordField, FailureAlert, StepText, SubmitButton } from "@/components/account/form-parts";
import { RecoveryCodes } from "@/components/account/recovery-codes";
import { text, useAccountForm } from "@/components/account/use-account-form";
import { Button } from "@/components/ui/button";

type Props = { /** An app is connected already: a code from it is needed too. */ enrolled: boolean; email: string; doneLabel: string; onDone: () => void; onCodes?: () => void; /** Opened by a click on this page, so the focus moves here. */ focusStart?: boolean };

/**
 * Connects an authenticator app: proof of who is asking -> QR code and first code -> recovery codes.
 * The page underneath reloads its data as soon as the first code is accepted, so the step lives here and not in the data.
 */
export function EnrollAuthenticator({ enrolled, email, doneLabel, onDone, onCodes, focusStart = false }: Props) {
  const [enrollment, setEnrollment] = useState<MfaEnrollment | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [restarted, setRestarted] = useState(false);
  // Fixed when it opens: the data underneath says "enrolled" as soon as the first code is accepted.
  const [replacing] = useState(enrolled);
  if (codes) return <RecoveryCodes codes={codes} email={email} doneLabel={doneLabel} onDone={onDone} />;
  if (enrollment) {
    const verified = (list: string[]) => {
      setCodes(list);
      onCodes?.();
    };
    const restart = () => {
      setEnrollment(null);
      setRestarted(true);
    };
    return <Verify enrollment={enrollment} replacing={replacing} onVerified={verified} onRestart={restart} />;
  }
  return <Start replacing={replacing} focus={focusStart || restarted} onStarted={setEnrollment} />;
}

function Start({ replacing, focus, onStarted }: { replacing: boolean; focus: boolean; onStarted: (enrollment: MfaEnrollment) => void }) {
  const t = useTranslations("account.setup");
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await startMfaEnrollAction({ currentPassword: text(data, "currentPassword"), code: replacing ? text(data, "code") : undefined });
    if (!result.ok) return result;
    onStarted(result.data);
    return null;
  });
  return (
    <form {...formProps} className="space-y-4">
      <StepText focus={focus} className="text-sm text-muted-foreground">
        {replacing ? t("replaceIntro") : `${t("intro")} ${t("proofIntro")}`}
      </StepText>
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <CurrentPasswordField failure={failure} />
        {replacing ? <CodeField failure={failure} /> : null}
        <SubmitButton pending={pending} label={replacing ? t("replaceStart") : t("start")} pendingLabel={t("starting")} className="w-full" />
      </fieldset>
    </form>
  );
}

/** Only ever an image source: the SVG is never put into the page as markup. */
function qrImageSource(qrCode: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrCode.slice(qrCode.indexOf(",") + 1))}`;
}

type VerifyProps = { enrollment: MfaEnrollment; replacing: boolean; onVerified: (codes: string[]) => void; onRestart: () => void };

function Verify({ enrollment, replacing, onVerified, onRestart }: VerifyProps) {
  const t = useTranslations("account.setup");
  const tCodes = useTranslations("account.codes");
  const [copy, setCopy] = useState<"copied" | "keyCopyFailed" | null>(null);
  const { pending, failure, formProps } = useAccountForm(async (data) => {
    const result = await verifyMfaEnrollAction(enrollment.factorId, text(data, "code"));
    if (!result.ok) return result;
    onVerified(result.data.recoveryCodes);
    return null;
  });

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(enrollment.secret);
      setCopy("copied");
    } catch {
      setCopy("keyCopyFailed"); // the key stays on the screen to be typed
    }
  }

  return (
    <form {...formProps} className="space-y-4">
      <div className="space-y-3">
        <StepText className="text-sm font-medium">{t("scan")}</StepText>
        {/* White in dark mode as well: cameras need the contrast. */}
        <div className="mx-auto w-fit rounded-md border bg-white p-3">
          <Image src={qrImageSource(enrollment.qrCode)} alt={t("qrAlt")} width={184} height={184} unoptimized />
        </div>
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t("manual")}</p>
          <div className="flex items-center gap-2">
            <code data-testid="mfa-secret" className="min-w-0 flex-1 select-all break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs tabular-nums">
              {enrollment.secret}
            </code>
            <Button type="button" variant="outline" size="icon" className="size-11 shrink-0 cursor-pointer" aria-label={t("copyKey")} onClick={copyKey}>
              <Copy aria-hidden="true" />
            </Button>
          </div>
          <p role="status" className="text-xs text-muted-foreground">
            {copy ? tCodes(copy) : ""}
          </p>
        </div>
      </div>
      <p className="text-sm font-medium">{t("enter")}</p>
      <FailureAlert failure={failure} />
      <fieldset disabled={pending} className="space-y-4">
        <CodeField failure={failure} />
        <SubmitButton pending={pending} label={replacing ? t("verifyReplace") : t("verify")} pendingLabel={t("verifying")} className="w-full" />
        <Button type="button" variant="ghost" className="min-h-11 w-full cursor-pointer" onClick={onRestart}>
          {t("restart")}
        </Button>
      </fieldset>
    </form>
  );
}
