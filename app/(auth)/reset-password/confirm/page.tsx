import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { confirmResetLinkAction } from "@/app/(auth)/password-actions";
import { AuthCard } from "@/components/account/auth-card";
import { PendingButton } from "@/components/account/form-parts";
import { Alert } from "@/components/ui/alert";
import { readResetLink, RESET_LINK_FAILED_PATH } from "@/lib/auth/reset-link";
import { firstParam, type PageSearchParams } from "@/lib/search-params";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.confirm");
  return { title: t("title") };
}

/** Between the emailed link and the new password: the click spends the link, opening the page does not. */
export default async function ConfirmResetPage({ searchParams }: { searchParams: PageSearchParams }) {
  if (!(await readResetLink())) redirect(RESET_LINK_FAILED_PATH);
  const [params, t, tErrors, tAccount] = await Promise.all([
    searchParams,
    getTranslations("account.confirm"),
    getTranslations("errors"),
    getTranslations("account"),
  ]);
  const error = firstParam(params.error);
  return (
    <AuthCard title={t("title")} subtitle={t("subtitle")}>
      {error ? <Alert variant="destructive">{error === "rate_limited" ? tAccount("rateLimited") : tErrors("auth_unavailable")}</Alert> : null}
      <form action={confirmResetLinkAction}>
        <PendingButton label={t("submit")} pendingLabel={t("submitting")} className="w-full" />
      </form>
      <p className="text-sm text-muted-foreground">{t("body")}</p>
    </AuthCard>
  );
}
