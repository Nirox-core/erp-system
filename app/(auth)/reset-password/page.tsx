import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { ResetPassword } from "@/components/account/password-forms";
import { RESET_LINK_FAILED_PATH } from "@/lib/auth/reset-link";
import { getServerSessionContext } from "@/lib/auth/server";
import { mfaUrl } from "@/lib/auth/sign-in-url";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.reset");
  return { title: t("title") };
}

/** Reached from an emailed link. Whether this session came from one is decided in Postgres when the form is sent. */
export default async function ResetPasswordPage() {
  const session = await getServerSessionContext();
  // Not "your link is used up": it may be fine. The error page offers another try.
  if (session.uncertain && !session.endedByInactivity) throw new Error("Supabase Auth did not answer");
  if (!session.userId) redirect(RESET_LINK_FAILED_PATH);
  if (session.mfa.state === "challenge" && !session.passwordRecoveryOnly) redirect(mfaUrl("challenge", "/reset-password"));
  return <ResetPassword email={session.email ?? ""} />;
}
