import { getTranslations } from "next-intl/server";

import { TaxRatesForm } from "@/components/settings/tax-rates-form";
import { Alert } from "@/components/ui/alert";
import { KeepTyped } from "@/components/shell/keep-typed";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getTaxRates } from "@/lib/tax/queries";

export const dynamic = "force-dynamic";

export default async function TaxRatesPage() {
  const session = await requirePagePermission("settings.view", "/settings/tax");
  const [rates, t] = await Promise.all([getTaxRates(), getTranslations("settings.taxRates")]);
  return (
    <section className="space-y-4" aria-labelledby="tax-rates-title">
      <div className="space-y-1">
        <h1 id="tax-rates-title" className="text-base font-semibold">
          {t("title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      {!rates ? (
        <Alert variant="destructive">{t("noProfile")}</Alert>
      ) : rates.regime === "NONE" ? (
        <Alert>{t("noTax")}</Alert>
      ) : (
        // Keyed by the saved version: a reload after any save starts from the stored rates.
        <KeepTyped version={String(rates.updatedAt)}>
          <TaxRatesForm initial={rates} canEdit={can(session.role, "settings.manage")} />
        </KeepTyped>
      )}
    </section>
  );
}
