import { getLocale, getTranslations } from "next-intl/server";

import { AddLocationForm, BrandingForm } from "@/components/settings/workspace-forms";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { DEFAULT_ACCENT } from "@/lib/color";
import { TAX_REGIMES } from "@/lib/onboarding/schema";
import { signBrandingUrl } from "@/lib/supabase/storage";
import { getWorkspaceSettings } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function WorkspaceSettingsPage() {
  const session = await requirePagePermission("settings.view", "/settings");
  const [settings, locale, t, tOnb] = await Promise.all([
    getWorkspaceSettings(),
    getLocale(),
    getTranslations("settings"),
    getTranslations("onboarding"),
  ]);
  const { tenant, taxProfile, locations } = settings;
  const logoUrl = await signBrandingUrl(session.tenantId, tenant.logoPath);
  const regionNames = new Intl.DisplayNames([locale], { type: "region" });
  const regime = TAX_REGIMES.find((r) => r === taxProfile?.regime);

  return (
    <div className="space-y-6">
      <h1 className="sr-only">{t("workspaceTitle")}</h1>
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("workspaceTitle")}</CardTitle>
          <CardDescription>{t("workspaceSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <BrandingForm
            canEdit={can(session.role, "settings.manage")}
            initial={{
              name: tenant.name,
              accentColor: (tenant.accentColor ?? DEFAULT_ACCENT).toLowerCase(),
              invoiceFooter: tenant.invoiceFooter ?? "",
              quoteFooter: tenant.quoteFooter ?? "",
              logoUrl,
            }}
          />
        </CardContent>
      </Card>

      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("regionTitle")}</CardTitle>
          <CardDescription>{t("regionSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">{t("country")}</dt>
              <dd>{regionNames.of(tenant.countryCode) ?? tenant.countryCode}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("currency")}</dt>
              <dd className="tabular-nums">{tenant.baseCurrency ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("timezone")}</dt>
              <dd>{tenant.timezone ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("units")}</dt>
              <dd>
                {tenant.weightUnit ?? "—"} / {tenant.dimensionUnit ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("taxProfile")}</dt>
              <dd>
                {taxProfile ? (
                  <>
                    {taxProfile.name}
                    {regime ? <span className="text-muted-foreground"> · {tOnb(`regimes.${regime}`)}</span> : null}
                    <span className="block text-xs text-muted-foreground">
                      {taxProfile.pricesIncludeTax ? t("pricesInclTax") : t("pricesExclTax")}
                    </span>
                  </>
                ) : (
                  "—"
                )}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("taxId")}</dt>
              <dd className="font-mono tabular-nums">{taxProfile?.taxId ?? "—"}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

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
    </div>
  );
}
