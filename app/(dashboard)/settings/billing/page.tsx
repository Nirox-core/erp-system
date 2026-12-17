import { getLocale, getTranslations } from "next-intl/server";

import { billingAdapterFor } from "@/adapters/billing";
import { PlanSwitcher } from "@/components/settings/plan-switcher";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { requirePagePermission } from "@/lib/auth/guards";
import { formatDate, formatMinorUnits, formatNumber } from "@/lib/format";
import { getBillingOverview, type PlanSummary, type UsageMetric } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const PROVIDERS = ["razorpay", "stripe", "internal", "sandbox"] as const;
const STATUSES = ["trialing", "active", "past_due", "canceled"] as const;

export default async function BillingPage() {
  await requirePagePermission("billing.manage", "/settings/billing");
  const [billing, locale, t] = await Promise.all([getBillingOverview(), getLocale(), getTranslations("billing")]);
  const sub = billing.subscription;
  const provider = PROVIDERS.find((p) => p === sub?.provider) ?? "none";
  const status = STATUSES.find((s) => s === sub?.status);
  const adapter = billingAdapterFor(billing.countryCode, billing.currency ?? "USD");
  // Phase 2: only the sandbox simulator can complete a switch, and only for Sandbox Mode
  // workspaces (the database enforces the same rule).
  const currentIndex = billing.plans.findIndex((p) => p.code === sub?.planCode);
  const canSwitch = adapter.mode === "sandbox" && billing.sandboxMode;

  const usageLabel = (m: UsageMetric) =>
    m.limit === null
      ? t("ofUnlimited", { used: formatNumber(m.used, locale) })
      : t("of", { used: formatNumber(m.used, locale), limit: formatNumber(m.limit, locale) });

  const limitLines = (p: PlanSummary) =>
    (["skus", "monthlyOrders", "warehouses", "channels", "seats"] as const).map((key) =>
      t("limitLine", {
        value: p.limits[key] === null ? t("unlimitedShort") : formatNumber(p.limits[key], locale),
        label: t(`metrics.${key}`),
      })
    );

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-base font-semibold">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>

      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("currentPlan")}</CardTitle>
          {sub?.isInternal ? <CardDescription>{t("internalPlan")}</CardDescription> : null}
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">{t("currentPlan")}</dt>
              <dd className="font-medium">{sub?.planName ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("status")}</dt>
              <dd>
                {status ? (
                  <StatusBadge tone={status === "active" ? "success" : status === "trialing" ? "info" : "warning"}>
                    {t(`statusName.${status}`)}
                  </StatusBadge>
                ) : (
                  "—"
                )}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("provider")}</dt>
              <dd>{t(`providerName.${provider}`)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{sub?.trialEndsAt && status === "trialing" ? t("trialEnds") : t("renews")}</dt>
              <dd className="tabular-nums">
                {formatDate((status === "trialing" ? sub?.trialEndsAt : sub?.periodEnd) ?? null, locale)}
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">{t("usage")}</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {billing.usage.map((m) => {
              const pct = m.limit === null || m.limit === 0 ? null : Math.round((m.used / m.limit) * 100);
              return (
                <li key={m.key} className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-2 text-sm">
                    <span>{t(`metrics.${m.key}`)}</span>
                    <span className="text-muted-foreground tabular-nums">{usageLabel(m)}</span>
                  </div>
                  <Progress value={pct} label={`${t(`metrics.${m.key}`)}: ${usageLabel(m)}`} />
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>

      {!sub?.isInternal ? (
        <section aria-labelledby="plans-title" className="space-y-3">
          <h2 id="plans-title" className="text-base font-semibold">
            {t("plans")}
          </h2>
          {canSwitch ? (
            <Alert>{t("sandboxNote", { provider: t(`providerName.${adapter.provider}`) })}</Alert>
          ) : (
            // Not Sandbox Mode (or live env without credentials): say why switching is off and how
            // to demo it, instead of a generic error.
            <Alert>
              <p className="font-medium">{t("livePendingTitle")}</p>
              <p className="mt-1 text-muted-foreground">
                {t("livePendingBody", { provider: t(`providerName.${adapter.provider}`) })}
              </p>
            </Alert>
          )}
          <PlanSwitcher
            canChange={canSwitch}
            plans={billing.plans.map((p, index) => ({
              code: p.code,
              name: p.name,
              priceLabel: p.priceMinor === null ? t("priceUnavailable") : formatMinorUnits(p.priceMinor, billing.currency, locale),
              limitLines: limitLines(p),
              current: p.code === sub?.planCode,
              downgrade: index < currentIndex,
            }))}
          />
        </section>
      ) : null}
    </div>
  );
}
