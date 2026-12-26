import { getTranslations } from "next-intl/server";

import { DocumentSeriesCard } from "@/components/settings/document-series-card";
import { BusinessProfileForm } from "@/components/settings/business-profile-form";
import { MyProfileForm } from "@/components/settings/my-profile-form";
import { AddLocationForm, BrandingForm } from "@/components/settings/workspace-forms";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { can } from "@/lib/auth/rbac";
import { getServerSessionContext } from "@/lib/auth/server";
import { DEFAULT_ACCENT } from "@/lib/color";
import { signBrandingUrl } from "@/lib/supabase/storage";
import { getBusinessProfile, getMyProfile, getWorkspaceSettings, SettingsForbiddenError } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function WorkspaceSettingsPage() {
  const session = await getServerSessionContext();
  const hasSettingsView = can(session.role, "settings.view");
  const [myProfile, t, tSettings, tOnb] = await Promise.all([
    getMyProfile(),
    getTranslations("settings"),
    getTranslations("settings.myProfile"),
    getTranslations("onboarding"),
  ]);

  let businessProfile: Awaited<ReturnType<typeof getBusinessProfile>> | null = null;
  let workspace: Awaited<ReturnType<typeof getWorkspaceSettings>> | null = null;
  let logoUrl: string | null = null;

  if (hasSettingsView) {
    try {
      businessProfile = await getBusinessProfile();
      workspace = await getWorkspaceSettings();
      logoUrl = await signBrandingUrl(session.tenantId!, workspace.tenant.logoPath);
    } catch (err) {
      if (!(err instanceof SettingsForbiddenError)) throw err;
    }
  }

  const tenant = workspace?.tenant;
  const locations = workspace?.locations ?? [];

  return (
    <div className="space-y-6">
      <h1 className="sr-only">{tSettings("title")}</h1>

      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{tSettings("title")}</CardTitle>
          <CardDescription>{tSettings("subtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <MyProfileForm initial={myProfile} />
        </CardContent>
      </Card>

      {businessProfile ? (
        <Card id="business-profile" className="scroll-mt-20 shadow-none">
          <CardHeader>
            <CardTitle className="text-base">{t("businessProfile.title")}</CardTitle>
            <CardDescription>{t("businessProfile.subtitle")}</CardDescription>
          </CardHeader>
          <CardContent>
            <BusinessProfileForm initial={businessProfile} />
          </CardContent>
        </Card>
      ) : null}

      {tenant && hasSettingsView ? (
        <>
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="text-base">{t("workspaceTitle")}</CardTitle>
              <CardDescription>{t("workspaceSubtitle")}</CardDescription>
            </CardHeader>
            <CardContent>
              <BrandingForm
                canEdit={can(session.role, "settings.manage")}
                initial={{
                  accentColor: (tenant.accentColor ?? DEFAULT_ACCENT).toLowerCase(),
                  quoteFooter: tenant.quoteFooter ?? "",
                  logoUrl,
                }}
              />
            </CardContent>
          </Card>

          {workspace?.fyPrefixReminder && can(session.role, "invoices.fy_confirm") ? (
            <DocumentSeriesCard reminder={workspace.fyPrefixReminder} timeZone={tenant.timezone ?? "UTC"} canEdit={can(session.role, "invoices.series")} />
          ) : null}

          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="text-base">{t("locationsTitle")}</CardTitle>
              <CardDescription>{t("locationsSubtitle")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <ul className="divide-y rounded-md border">
                {locations.map((l) => (
                  <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-sm">{l.name}</p>
                      <p className="font-mono text-xs text-muted-foreground tabular-nums">
                        {l.code}
                        {l.city ? <span className="font-sans"> · {l.city}</span> : null}
                      </p>
                    </div>
                    <StatusBadge tone="neutral">{l.isRetailStore ? tOnb("store") : tOnb("warehouse")}</StatusBadge>
                  </li>
                ))}
              </ul>
              {can(session.role, "locations.manage") ? <AddLocationForm /> : null}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}