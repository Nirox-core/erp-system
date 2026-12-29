import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";

import { ChangePasswordForm } from "@/components/account/password-forms";
import { TwoStepCard, type TwoStepView } from "@/components/account/two-step-card";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { signInPath, workspaceEntryPath } from "@/lib/auth/guards";
import { getMfaOverview } from "@/lib/auth/mfa";
import { getServerSessionContext, hasTenantSession } from "@/lib/auth/server";
import { formatDate } from "@/lib/format";

export const dynamic = "force-dynamic";

const PATH = "/settings/security";
/** Supabase Auth wants a different name for every app, so startMfaEnrollAction adds the time. The card shows the date itself. */
const ENROLLED_AT = / \(\d{4}-\d\d-\d\dT[\d:.]+Z\)$/;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.security");
  return { title: t("title") };
}

/** Only what the card shows. Null when it cannot be read right now: changing the password must still work then. */
async function readTwoStep(locale: string): Promise<TwoStepView | null> {
  try {
    const overview = await getMfaOverview();
    if (!overview) return null;
    return {
      enrolled: overview.enrolled,
      roleRequired: overview.roleRequired,
      factors: overview.factors.map((f) => ({ id: f.id, name: f.name?.replace(ENROLLED_AT, "") || null, connectedOn: formatDate(f.createdAt, locale) })),
      recoveryCodesLeft: overview.recoveryCodesLeft,
    };
  } catch (err) {
    console.error("[account] two-step login could not be read", err);
    return null;
  }
}

/** The signed-in person's own login. Every role, so there is no permission to check; the actions check the session again. */
export default async function AccountSecurityPage() {
  const session = await getServerSessionContext();
  if (!session.userId) redirect(await signInPath(session, PATH));
  if (!hasTenantSession(session)) redirect(await workspaceEntryPath(session, PATH));
  const t = await getTranslations("account.security");
  if (session.impersonation) {
    return (
      <>
        <h1 className="sr-only">{t("title")}</h1>
        <Alert>{t("support")}</Alert>
      </>
    );
  }
  const email = session.email ?? "";
  const twoStep = await readTwoStep(await getLocale());
  return (
    <div className="space-y-6">
      <h1 className="sr-only">{t("title")}</h1>
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("emailTitle")}</CardTitle>
          <CardDescription>{t("emailSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">{t("emailActive")}</p>
        </CardContent>
      </Card>
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("totpTitle")}</CardTitle>
          <CardDescription>{t("totpSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <TwoStepCard view={twoStep} email={email} />
        </CardContent>
      </Card>
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("passwordTitle")}</CardTitle>
          <CardDescription>{t("passwordSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <ChangePasswordForm email={email} />
        </CardContent>
      </Card>
    </div>
  );
}
