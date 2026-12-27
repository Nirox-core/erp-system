import { ArrowRight, ChevronRight } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { fieldChanges, formatAuditValue, humanizeKey, type FieldChange } from "@/lib/audit/changes";

/** Fields whose name does not read well on its own. */
const LABELLED = [
  "assigned_user_id", "awb", "barcode", "bin_id", "bundle_items", "cost_price", "country_code", "credit_note_id", "expiry_warning_days", "extra_costs",
  "gstin", "height_cm", "hsn_sac", "is_active", "is_bundle", "is_default", "is_retail_store", "is_transport_service", "item_kind", "item_url", "length_cm", "margin_pct", "mrp",
  "price_list_id", "purchase_cost", "selling_price", "service_tax_mode", "sku", "skus", "tax_id", "tax_profile_id", "uom", "variant_of", "website_qty", "weight_kg", "width_cm",
] as const;
const isLabelled = (key: string): key is (typeof LABELLED)[number] => (LABELLED as readonly string[]).includes(key);

/** More than this many fields fold away (a new product records about 25). */
const SHOWN = 5;

/**
 * "Field: old -> new" for one audit row, for History (server) and the action log (client). The values must already be
 * stripped for the reader's role: this only formats them.
 */
export function FieldChanges({
  before,
  after,
  timeZone,
  expanded = false,
}: {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  timeZone?: string;
  /** Show every field instead of folding a long list. */
  expanded?: boolean;
}) {
  const t = useTranslations("history");
  const changes = fieldChanges(before, after);
  if (changes.length === 0) return null;
  if (expanded || changes.length <= SHOWN) return <ChangeList changes={changes} timeZone={timeZone} />;
  return (
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer items-center gap-1 text-xs font-medium underline-offset-2 hover:underline">
        <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
        {t("showFields", { count: changes.length })}
      </summary>
      <ChangeList changes={changes} timeZone={timeZone} />
    </details>
  );
}

function ChangeList({ changes, timeZone }: { changes: FieldChange[]; timeZone?: string }) {
  const t = useTranslations("history");
  const locale = useLocale();
  const words = { yes: t("yes"), no: t("no"), hidden: t("hidden"), empty: "—" };
  const text = (value: unknown, key: string) => formatAuditValue(value, key, { locale, timeZone, words });
  return (
    <dl className="space-y-1.5 text-xs">
      {changes.map(({ key, before, after }) => (
        <div key={key} data-change={key} className="grid gap-x-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
          <dt className="break-words text-muted-foreground">{isLabelled(key) ? t(`field.${key}`) : humanizeKey(key)}</dt>
          <dd className="min-w-0 break-words tabular-nums [overflow-wrap:anywhere]">
            {before === undefined ? (
              // The old value was not recorded: do not claim that it was empty.
              text(after, key)
            ) : (
              <>
                <span className="sr-only">{t("from")} </span>
                <span className="text-muted-foreground">{text(before, key)}</span>
                {after === undefined ? null : (
                  <>
                    <ArrowRight className="mx-1 inline size-3 text-muted-foreground" aria-hidden="true" />
                    <span className="sr-only"> {t("to")} </span>
                    <span className="font-medium">{text(after, key)}</span>
                  </>
                )}
              </>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}
