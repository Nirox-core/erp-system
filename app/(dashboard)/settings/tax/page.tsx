import { getTranslations } from "next-intl/server";

import { TaxRatesForm } from "@/components/settings/tax-rates-form";
import { TaxStampProvider } from "@/components/settings/tax-stamp";
import { TransportCard } from "@/components/settings/transport-card";
import { Alert } from "@/components/ui/alert";
import { KeepTyped } from "@/components/shell/keep-typed";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getTaxRates, getTransportSettings } from "@/lib/tax/queries";

export const dynamic = "force-dynamic";

export default async function TaxRatesPage() {
  const session = await requirePagePermission("settings.view", "/settings/tax");
  const [rates, transport, t] = await Promise.all([getTaxRates(), getTransportSettings(), getTranslations("settings.taxRates")]);
  return (
    <section className="space-y-6" aria-labelledby="tax-rates-title">
      <div className="space-y-1">
        <h1 id="tax-rates-title" className="text-base font-semibold">
          {t("title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <TaxStampProvider>
        {!rates ? (
          <Alert variant="destructive">{t("noProfile")}</Alert>
        ) : rates.regime === "NONE" ? (
          <Alert>{t("noTax")}</Alert>
        ) : (
          // Keyed by the saved rates, not by the version of the whole profile: saving Transport charge below must not
          // throw away rates that are still being typed.
          <KeepTyped version={JSON.stringify([rates.defaultRate, rates.codes.map((c) => [c.code, c.rate, c.category])])}>
            <TaxRatesForm initial={rates} canEdit={can(session.role, "settings.manage")} />
          </KeepTyped>
        )}
        {transport ? (
          <KeepTyped version={transport.defaultService?.id ?? "none"}>
            <TransportCard initial={transport} canEdit={can(session.role, "catalog.manage")} india={rates?.regime === "IN_GST"} />
          </KeepTyped>
        ) : null}
      </TaxStampProvider>
    </section>
  );
}
