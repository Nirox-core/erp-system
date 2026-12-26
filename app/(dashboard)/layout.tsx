import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations } from "next-intl/server";

import { FyPrefixBanner } from "@/components/invoices/fy-prefix-reminder";
import { AppShell, SIDEBAR_COOKIE } from "@/components/shell/app-shell";
import { NAV_ITEMS } from "@/components/shell/nav-config";
import { Alert } from "@/components/ui/alert";
import { signInPath, workspaceEntryPath } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getServerSessionContext, hasTenantSession } from "@/lib/auth/server";
import { accentStyle } from "@/lib/color";
import { signBrandingUrl } from "@/lib/supabase/storage";
import { MarketplaceForbiddenError, getSyncHealth } from "@/lib/marketplace/queries";
import { getMyNotificationPreferences } from "@/lib/notifications/queries";
import { shellItemsToDto } from "@/lib/notifications/shell-map";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";
/** The Copilot drawer sends its Server Actions from whichever dashboard page is open. */
export const maxDuration = 60;

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSessionContext();
  if (!session.userId) redirect(await signInPath(session, "/dashboard"));
  if (!hasTenantSession(session)) redirect(await workspaceEntryPath(session, "/dashboard"));

  const alertsEnabled = can(session.role, "alerts.view");
  const [shell, cookieStore, tRoles, tShell, alertPrefs] = await Promise.all([
    getShellData({ countUnknownTax: true }),
    cookies(),
    getTranslations("roles"),
    getTranslations("shell"),
    alertsEnabled ? getMyNotificationPreferences() : Promise.resolve(null),
  ]);
  const logoUrl = await signBrandingUrl(session.tenantId, shell.tenant.logoPath);

  let syncHealth: Awaited<ReturnType<typeof getSyncHealth>> | null = null;
  if (can(session.role, "channels.sync_logs")) {
    try {
      syncHealth = await getSyncHealth();
    } catch (err) {
      if (!(err instanceof MarketplaceForbiddenError)) {
        console.error("[layout] sync health read failed", err);
      }
    }
  }

  return (
    <NextIntlClientProvider>
    <AppShell
      // Keyed by workspace: no open form or drawer survives a change of workspace.
      key={session.tenantId}
      accentVars={accentStyle(shell.tenant.accentColor)}
      navItems={NAV_ITEMS.filter((item) => can(session.role, item.permission))}
      initialCollapsed={cookieStore.get(SIDEBAR_COOKIE)?.value === "collapsed"}
      workspace={{ tenantId: session.tenantId, tenantName: shell.tenant.name, role: session.role }}
      workspaces={session.memberships.map((m) => ({ tenantId: m.tenantId, tenantName: m.tenantName, role: m.role }))}
      logoUrl={logoUrl}
      sandbox={shell.tenant.sandboxMode}
      user={{ email: session.email ?? "", fullName: session.fullName, roleLabel: tRoles(session.role) }}
      channels={shell.channels}
      syncHealth={syncHealth}
      notificationItems={shellItemsToDto(shell.notifications)}
      unreadCount={shell.unreadCount}
      latestSeq={shell.latestSeq}
      alertChimeEnabled={alertPrefs?.chimeEnabled ?? true}
      alertToastEnabled={alertPrefs?.toastEnabled ?? true}
      nowMs={Date.now()}
      impersonation={session.impersonation}
      impersonationEnded={session.impersonationEnded}
      workspaceSuspended={session.workspaceSuspended}
      isPlatformAdmin={session.isPlatformAdmin}
      copilotEnabled={can(session.role, "ai.copilot")}
      timeZone={shell.tenant.timezone}
    >
      {shell.unknownTaxProducts > 0 ? (
        <Alert className="mx-auto mb-4 flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2 border-amber-600/40 text-amber-800 dark:text-amber-300 print:hidden">
          <span className="tabular-nums">{tShell("unknownTaxBanner", { count: shell.unknownTaxProducts })}</span>
          <Link href="/catalog?tax=unknown" className="inline-flex min-h-11 items-center font-medium underline underline-offset-2">
            {tShell("unknownTaxBannerCta")}
          </Link>
        </Alert>
      ) : null}
      {shell.fyPrefixReminder?.needed && can(session.role, "invoices.fy_confirm") ? <FyPrefixBanner reminder={shell.fyPrefixReminder} /> : null}
      {children}
    </AppShell>
    </NextIntlClientProvider>
  );
}
