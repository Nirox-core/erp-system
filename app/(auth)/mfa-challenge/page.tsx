import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AuthCard, SignOutFooter } from "@/components/account/auth-card";
import { MfaChallenge } from "@/components/account/mfa-challenge";
import { signInPath } from "@/lib/auth/guards";
import { maskEmailAddress } from "@/lib/auth/email-otp";
import { getMfaOverview } from "@/lib/auth/mfa";
import { getServerSessionContext } from "@/lib/auth/server";
import { MFA_CHALLENGE_PATH, safeNext } from "@/lib/auth/sign-in-url";
import { firstParam, type PageSearchParams } from "@/lib/search-params";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.challenge");
  return { title: t("title") };
}

export default async function MfaChallengePage({ searchParams }: { searchParams: PageSearchParams }) {
  const [session, params] = await Promise.all([getServerSessionContext(), searchParams]);
  if (!session.userId) redirect(await signInPath(session, MFA_CHALLENGE_PATH));
  const overview = await getMfaOverview();
  if (!overview) redirect(await signInPath(session, MFA_CHALLENGE_PATH));
  const next = safeNext(firstParam(params.next));
  if (session.passwordRecoveryOnly && next === "/reset-password") redirect("/reset-password");
  if (overview.state === "ok") redirect(next ?? "/dashboard");
  const factor = overview.factors[0] ?? null;
  const maskedEmail = session.email ? maskEmailAddress(session.email) : null;
  const t = await getTranslations("account.challenge");
  return (
    <AuthCard title={t("title")} subtitle={t("subtitleEmail")}>
      <MfaChallenge
        next={next}
        totpFactorId={factor?.id ?? null}
        maskedEmail={maskedEmail}
        initialSend={null}
        otpSessionKey={session.authSessionId}
      />
      <SignOutFooter email={session.email} />
    </AuthCard>
  );
}