"use client";

import { useTranslations } from "next-intl";

import { LineTax, LineTaxSelect, NO_TAX_CHOICE, SetUpRatesLink, useChangedText, type TaxChoice } from "@/components/commerce/line-tax";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import type { TaxCodeTable } from "@/lib/tax/rates";
import type { TransportServiceDTO, TransportSettingsDTO } from "@/lib/tax/transport-schemas";

/** The transport charge of a bill that is still being typed. */
export type TransportDraft = { productId: string; amount: string; /** An amount was dropped because the currency changed. */ cleared?: boolean } & TaxChoice;

export const newTransport = (settings: TransportSettingsDTO | null): TransportDraft => ({ productId: settings?.defaultService?.id ?? "", amount: "", ...NO_TAX_CHOICE });

/** Empty or 0: the bill gets no transport line. */
export const isCharged = (amount: string) => amount.trim() !== "" && !/^0+(\.0*)?$/.test(amount.trim());

/** An amount typed in another currency means nothing in the new one. */
export const clearAmount = (draft: TransportDraft): TransportDraft => ({ ...draft, amount: "", cleared: draft.cleared || isCharged(draft.amount) });

/** "Same as goods" for a service that takes the rate of the goods, else the item's own code. */
export function useOwnTaxLabel() {
  const t = useTranslations("lineTax");
  return (serviceTaxMode: string | null | undefined) => t(serviceTaxMode === "same_as_goods" ? "sameAsGoods" : "ownProduct");
}

/** No Service item to charge transport with: where to make one, or whom to ask. */
export function NoTransportItem({ canSetUp }: { canSetUp: boolean }) {
  const t = useTranslations("transport");
  return canSetUp ? (
    <div className="space-y-1">
      <p className="text-sm text-muted-foreground">{t("noItem")}</p>
      <SetUpRatesLink>{t("setUp")}</SetUpRatesLink>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground">{t("noItemAsk")}</p>
  );
}

/**
 * Item, amount and GST of a transport charge: new orders, quotations and saved orders. The rate shown comes from the server.
 * `canOverrideTax` off (sales reps) = the rate is read-only.
 */
export function TransportFields({
  id,
  names,
  services,
  service,
  value,
  onChange,
  tax,
  table,
  keepLabel,
  canOverrideTax,
  canSaveOnItem,
}: {
  id: string;
  /** Validated paths of the inputs. */
  names: { productId?: string; amount?: string; tax?: string; reason?: string };
  /** Items to choose from; empty when the item is fixed. */
  services: readonly TransportServiceDTO[];
  service: { serviceTaxMode: string | null } | null;
  value: TransportDraft;
  onChange: (next: TransportDraft) => void;
  tax?: { code: string | null; rate: string; fallback: boolean } | null;
  table: TaxCodeTable | undefined;
  keepLabel?: string;
  canOverrideTax: boolean;
  canSaveOnItem: boolean;
}) {
  const t = useTranslations("transport");
  const ownLabel = useOwnTaxLabel();
  const changedText = useChangedText();
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        {services.length > 0 ? (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-item`}>{t("item")}</Label>
            <NativeSelect
              id={`${id}-item`}
              data-field={names.productId}
              className="min-h-11"
              value={value.productId}
              // A tax code was picked for the other item.
              onChange={(e) => onChange({ ...value, ...NO_TAX_CHOICE, productId: e.target.value })}
            >
              <option value="">{t("pickItem")}</option>
              {services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.sku})
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-amount`}>{t("amount")}</Label>
          <Input
            id={`${id}-amount`}
            data-field={names.amount}
            inputMode="decimal"
            autoComplete="off"
            value={value.amount}
            className="min-h-11 tabular-nums"
            onChange={(e) => onChange({ ...value, amount: e.target.value })}
          />
        </div>
      </div>
      {tax ? (
        <LineTax code={tax.code} rate={tax.rate} fallback={tax.fallback}>
          {/* Whoever may change it sees the code and reason in the fields below. */}
          {!canOverrideTax && value.taxCode ? <span className="block text-xs">{changedText(value.taxReason)}</span> : null}
        </LineTax>
      ) : null}
      {canOverrideTax && service ? (
        <LineTaxSelect
          id={`${id}-tax`}
          name={t("title")}
          field={names.tax}
          reasonField={names.reason}
          table={table}
          value={value}
          ownLabel={ownLabel(service.serviceTaxMode)}
          keepLabel={keepLabel}
          // A service taxed like the goods ignores its own code, so saving one on it would do nothing.
          canSaveOnItem={canSaveOnItem && service.serviceTaxMode !== "same_as_goods"}
          onChange={(next) => onChange({ ...value, ...next })}
        />
      ) : null}
    </div>
  );
}

/** The transport row of a new order or a quotation, under its lines. */
export function TransportSection({
  settings,
  canSetUp,
  ...fields
}: Omit<React.ComponentProps<typeof TransportFields>, "services" | "service"> & { settings: TransportSettingsDTO | null; canSetUp: boolean }) {
  const t = useTranslations("transport");
  const services = settings?.services ?? [];
  return (
    <section aria-labelledby={`${fields.id}-title`} className="space-y-2 rounded-md border p-3">
      <h3 id={`${fields.id}-title`} className="text-sm font-medium">
        {t("title")}
      </h3>
      {services.length === 0 ? (
        <NoTransportItem canSetUp={canSetUp} />
      ) : (
        <>
          <TransportFields {...fields} services={services} service={services.find((s) => s.id === fields.value.productId) ?? null} />
          {fields.value.cleared && !fields.value.amount ? (
            <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
              {t("currencyChanged")}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t("hint")}</p>
          )}
        </>
      )}
    </section>
  );
}
