import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";

import { signOutAction } from "@/app/(auth)/actions";
import { ResendConfirmation } from "@/components/auth/resend-confirmation";
import { InvitationList } from "@/components/onboarding/invitation-list";
import { CheckAgainButton } from "@/components/onboarding/check-again-button";
import { CreateWorkspace } from "@/components/onboarding/create-workspace";
import { IdleSignOut } from "@/components/shell/idle-sign-out";
import { WorkspaceSuspendedNotice } from "@/components/shell/workspace-suspended-notice";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { signInPath, workspaceEntryPath } from "@/lib/auth/guards";
import { getServerSessionContext, IMPERSONATION_ENDED_PATH, isEmailConfirmed } from "@/lib/auth/server";
import { listSessionInvitations } from "@/lib/db/pool";
import { toIso } from "@/lib/db/timestamps";
import { formatDate } from "@/lib/format";
import { COUNTRY_CODES, CURRENCIES, type CountryCode } from "@/lib/onboarding/schema";
import { isMembershipRole } from "@/types";

export const dynamic = "force-dynamic";

/** Pre-select the country from the browser's Accept-Language region when we have a preset. */
function countryFromAcceptLanguage(header: string | null): CountryCode {
  for (const part of (header ?? "").split(",")) {
    const region = part.split(";")[0]?.trim().split("-")[1]?.toUpperCase();
    if (region && (COUNTRY_CODES as readonly string[]).includes(region)) return region as CountryCode;
  }
  return "US";
}

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/**
 * A plain page first: an account without a workspace sees one button, and the four setup steps open only after it.
 * The workspace switcher links here with `?create=1`, because that click was already made.
 */
export default async function OnboardingPage({ searchParams }: Props) {
  const session = await getServerSessionContext();
  if (!session.userId || !session.accessToken) redirect(await signInPath(session, "/onboarding"));
  if (session.mfa.state !== "ok") redirect(await workspaceEntryPath(session, "/onboarding"));
  if (session.impersonationEnded) redirect(IMPERSONATION_ENDED_PATH);
  if (session.impersonation) redirect("/dashboard");
  if (session.workspaceSuspended) {
    return (
      <>
        <WorkspaceSuspendedNotice />
        <IdleSignOut />
      </>
    );
  }

  const [locale, t, tCommon, tRoles, headerStore, invitationRows, emailConfirmed, params] = await Promise.all([
    getLocale(),
    getTranslations("onboarding"),
    getTranslations("common"),
    getTranslations("roles"),
    headers(),
    listSessionInvitations(session.accessToken),
    isEmailConfirmed(),
    searchParams,
  ]);

  const regionNames = new Intl.DisplayNames([locale], { type: "region" });
  const currencyDisplay = new Intl.DisplayNames([locale], { type: "currency" });
  const countryNames = Object.fromEntries(
    COUNTRY_CODES.map((c) => [c, regionNames.of(c) ?? c])
  ) as Record<CountryCode, string>;
  const currencyNames = Object.fromEntries(CURRENCIES.map((c) => [c, currencyDisplay.of(c) ?? c]));

  const invitations = invitationRows.map((row) => ({
    id: row.invitation_id,
    tenantName: row.tenant_name,
    roleLabel: isMembershipRole(row.role) ? tRoles(row.role) : row.role,
    expiresLabel: formatDate(toIso(row.expires_at), locale),
  }));

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{t("welcomeTitle")}</h1>
          {session.memberships.length === 0 ? <p className="text-sm text-muted-foreground">{t("welcomeBody")}</p> : null}
          <p className="truncate text-xs text-muted-foreground">{t("signedInAs", { email: session.email ?? "" })}</p>
        </div>
        <div className="flex gap-2">
          {session.memberships.length > 0 ? (
            <Button asChild variant="outline" className="min-h-11">
              <Link href="/dashboard">{tCommon("back")}</Link>
            </Button>
          ) : null}
          <form action={signOutAction}>
            <Button type="submit" variant="ghost" className="min-h-11 cursor-pointer">
              {t("signOut")}
            </Button>
          </form>
        </div>
      </div>

      {invitations.length > 0 ? (
        <section id="invitations" aria-labelledby="invitations-title" className="space-y-3">
          <div>
            <h2 id="invitations-title" className="text-base font-semibold">
              {t("invitationsTitle")}
            </h2>
            <p className="text-sm text-muted-foreground">{t("invitationsBody")}</p>
          </div>
          <InvitationList invitations={invitations} />
          <p className="text-center text-xs uppercase tracking-wide text-muted-foreground">{t("or")}</p>
        </section>
      ) : null}

      {emailConfirmed ? (
        <CreateWorkspace
          startOpen={params.create === "1"}
          countryNames={countryNames}
          currencyNames={currencyNames}
          defaultCountry={countryFromAcceptLanguage(headerStore.get("accept-language"))}
        />
      ) : (
        <Alert role="group">
          <h2 className="text-base font-semibold">{t("confirmEmailTitle")}</h2>
          <p className="mt-1 text-sm">{t("confirmEmailBody", { email: session.email ?? "" })}</p>
          <div className="mt-3 flex flex-wrap items-start gap-2">
            <CheckAgainButton />
            <ResendConfirmation email={session.email ?? ""} />
          </div>
        </Alert>
      )}
      <IdleSignOut />
    </div>
  );
}
