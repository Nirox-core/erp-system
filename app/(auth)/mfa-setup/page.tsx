import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AuthCard, SignOutFooter } from "@/components/account/auth-card";
import { MfaSetup } from "@/components/account/mfa-setup";
import { signInPath } from "@/lib/auth/guards";
import { getServerSessionContext } from "@/lib/auth/server";
import { MFA_SETUP_PATH, mfaUrl, safeNext } from "@/lib/auth/sign-in-url";
import { firstParam, type PageSearchParams } from "@/lib/search-params";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.setup");
  return { title: t("title") };
}

export default async function MfaSetupPage({ searchParams }: { searchParams: PageSearchParams }) {
  const [session, params] = await Promise.all([getServerSessionContext(), searchParams]);
  if (!session.userId) redirect(await signInPath(session, MFA_SETUP_PATH));
  const next = safeNext(firstParam(params.next));
  // From the session alone: a call to Supabase Auth could fail and take recovery codes off the screen (see below).
  const { state, enrolled: on, roleRequired } = session.mfa;
  if (state === "challenge") redirect(mfaUrl("challenge", next));
  // No redirect once it is on: this page renders again the moment the first code is accepted, and the recovery codes,
  // shown once, are on the screen then.
  const t = await getTranslations("account.setup");
  return (
    <AuthCard title={on ? t("onTitle") : t("title")} subtitle={on ? t("onSubtitle") : roleRequired ? t("subtitleRequired") : t("subtitle")}>
      <MfaSetup enrolled={on} optional={!roleRequired} email={session.email ?? ""} next={next} />
      <SignOutFooter email={session.email} />
    </AuthCard>
  );
}
