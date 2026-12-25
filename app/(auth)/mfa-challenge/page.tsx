import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AuthCard, SignOutFooter } from "@/components/account/auth-card";
import { MfaChallenge } from "@/components/account/mfa-challenge";
import { signInPath } from "@/lib/auth/guards";
import { getMfaOverview } from "@/lib/auth/mfa";
import { getServerSessionContext } from "@/lib/auth/server";
import { MFA_CHALLENGE_PATH, mfaUrl, safeNext } from "@/lib/auth/sign-in-url";
import { firstParam, type PageSearchParams } from "@/lib/search-params";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.challenge");
  return { title: t("title") };
}

export default async function MfaChallengePage({ searchParams }: { searchParams: PageSearchParams }) {
  const [session, params] = await Promise.all([getServerSessionContext(), searchParams]);
  const overview = session.userId ? await getMfaOverview() : null;
  if (!overview) redirect(await signInPath(session, MFA_CHALLENGE_PATH));
  const next = safeNext(firstParam(params.next));
  if (overview.state === "ok") redirect(next ?? "/dashboard");
  if (overview.state === "setup") redirect(mfaUrl("setup", next));
  const factor = overview.factors[0];
  // Postgres sees an authenticator, Supabase Auth lists none: changed this moment. The error page loads it again.
  if (!factor) throw new Error("No authenticator to challenge");
  const t = await getTranslations("account.challenge");
  return (
    <AuthCard title={t("title")} subtitle={t("subtitle")}>
      <MfaChallenge factorId={factor.id} next={next} />
      <SignOutFooter email={session.email} />
    </AuthCard>
  );
}
