// Keep in sync with app.audit_key_is_sensitive() in migration 014.
// token covers access_token / refresh_token; secret covers client_secret / webhook_secret.
const SENSITIVE_KEY =
  /password|passwd|token|secret|api[_-]?key|private[_-]?key|credential|authorization|cookie|jwt|service[_-]?role/i;
// otp / pin / mpin only as a whole name segment. "pin_code" / "pinCode" (postal code) is kept.
const SENSITIVE_SEGMENT = /(^|[_-])(otp|m?pin(?![_-]?code))($|[_-])/i;
const SENSITIVE_CAMEL = /^(otp|m?pin(?!Code))[A-Z]|[a-z](Otp|M?Pin(?!Code))($|[A-Z_-])/;

export function isSensitiveAuditKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || SENSITIVE_SEGMENT.test(key) || SENSITIVE_CAMEL.test(key);
}

export function redactAuditValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactAuditValue(entry));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveAuditKey(key) ? "[redacted]" : redactAuditValue(entry);
    }
    return out;
  }
  return value;
}

export function changedAuditFields(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined
): { oldValues: Record<string, unknown>; newValues: Record<string, unknown> } {
  const oldValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};
  const keys = new Set([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  for (const key of keys) {
    const previous = before?.[key];
    const next = after?.[key];
    if (JSON.stringify(previous) === JSON.stringify(next)) continue;
    if (before && Object.prototype.hasOwnProperty.call(before, key)) {
      oldValues[key] = previous;
    }
    if (after && Object.prototype.hasOwnProperty.call(after, key)) {
      newValues[key] = next;
    }
  }
  return {
    oldValues: redactAuditValue(oldValues) as Record<string, unknown>,
    newValues: redactAuditValue(newValues) as Record<string, unknown>,
  };
}

/** snake_case, so costPrice and cost_price are the same name. */
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
// cost_price, purchase_cost, extra_costs, cost_breakdown, unit_cost, margin_pct, freight_charge ... margin_status only says whether
// an approval is needed.
const COST_FIELD = /(^|_)(costs?|purchase_costs?|extra_costs?|cost_breakdown|margins?|cogs|profit|freight)(_(?!status$)|$)/;
// Order and document money, for readers without orders.view_money. Catalog prices (mrp, selling_price) are not order money.
const MONEY_FIELD = /(^|_)(totals?|subtotal|amounts?|balance_due|unit_price|line_price|discount|refund)(_|$)/;

function stripUnknown(value: unknown, hideCost: boolean, hideMoney: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stripUnknown(entry, hideCost, hideMoney));
  }
  if (value !== null && typeof value === "object") {
    return stripRestrictedFields(value as Record<string, unknown>, hideCost, hideMoney);
  }
  return value;
}

export function stripRestrictedFields(
  value: Record<string, unknown>,
  hideCost: boolean,
  hideMoney = false
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (hideCost && COST_FIELD.test(snake(key))) continue;
    if (hideMoney && MONEY_FIELD.test(snake(key))) continue;
    out[key] = stripUnknown(entry, hideCost, hideMoney);
  }
  return out;
}
