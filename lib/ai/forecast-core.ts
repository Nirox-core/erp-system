/**
 * Demand forecast arithmetic. Integer math on scale-4 units (lib/money/decimal.ts), no floats, no model:
 *   daily rate     = (6 x sold30 + sold90) / 270, i.e. 2/3 weight on 30 days and 1/3 on 90 days;
 *                    sold30 / 30 when everything sold in the last 30 days (a new or restarted SKU)
 *   seasonality    = last year's units in the coming window / the window before it, kept within 0.5-2,
 *                    and 1 when last year sold fewer than 10 units in the earlier window
 *   days of cover  = available / (daily rate x seasonality)
 *   order quantity = rate x seasonality x (lead time + horizon + safety days), rounded up,
 *                    less available and incoming stock; never leaves stock below the reorder point
 * Units sold inside virtual combos are already part of the component's sold units. Pure and client-safe.
 */
import { FACTOR, UNITS, divRound, formatUnits, lineGross, parseUnits, roundUnits } from "../money/decimal.ts";

export const FORECAST_DEFAULTS = { safetyDays: 7, leadTimeDays: 14 } as const;
const B = BigInt;
const MIN_SEASON = FACTOR / B(2);
const MAX_SEASON = FACTOR * B(2);
const SEASON_BASE = B(10) * FACTOR;

export type ForecastInput = {
  productId: string; sku: string; name: string;
  sold30d: string; sold90d: string; combo30d: string; lastYearNext: string; lastYearPrev: string;
  available: string; reserved: string; incoming: string; inDraft: string; reorderPoint: number;
  costPrice: string | null; supplierId: string | null; supplierName: string | null; supplierSku: string | null; supplierCurrency: string | null;
  supplierPrice: string | null; leadTimeDays: number | null;
};
export type ForecastUrgency = "out" | "critical" | "soon" | "ok" | "idle";
export type ForecastItem = Omit<ForecastInput, "costPrice" | "supplierPrice" | "leadTimeDays"> & {
  leadTimeDays: number; leadTimeAssumed: boolean; dailyRate: string; seasonality: string; daysOfCover: string | null; stockoutDate: string | null;
  recommendedQty: string; unitPrice: string | null; priceCurrency: string | null; lineTotal: string | null; urgency: ForecastUrgency; explanation: string;
};
export type ForecastOptions = { asOf: string; horizonDays: number; safetyDays: number; baseCurrency: string };

const ceilDiv = (n: bigint, d: bigint) => (n <= UNITS.ZERO ? UNITS.ZERO : (n + d - UNITS.ONE) / d);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export function forecastItem(input: ForecastInput, opts: ForecastOptions): ForecastItem {
  const sold30 = parseUnits(input.sold30d);
  const sold90 = parseUnits(input.sold90d);
  const available = parseUnits(input.available);
  const incoming = parseUnits(input.incoming);
  const lead = input.leadTimeDays ?? FORECAST_DEFAULTS.leadTimeDays;

  const recentOnly = sold90 <= sold30;
  const rateNum = recentOnly ? sold30 : sold30 * B(6) + sold90;
  const rateDen = B(recentOnly ? 30 : 270);
  const prev = parseUnits(input.lastYearPrev);
  const raw = prev >= SEASON_BASE ? divRound(parseUnits(input.lastYearNext) * FACTOR, prev) : FACTOR;
  const season = raw < MIN_SEASON ? MIN_SEASON : raw > MAX_SEASON ? MAX_SEASON : raw;
  // Demand per day in scale-4 units is dayNum / dayDen, kept as a fraction until the end.
  const dayNum = rateNum * season;
  const dayDen = rateDen * FACTOR;

  const position = available + incoming;
  const days = B(lead + opts.horizonDays + opts.safetyDays);
  const target = ceilDiv(dayNum * days, dayDen * FACTOR) * FACTOR;
  const floor = B(input.reorderPoint) * FACTOR;
  const wanted = max(target, floor) - position;
  const recommended = ceilDiv(wanted, FACTOR) * FACTOR;

  // Whole tenths of a day, rounded down: never promise cover that is not there.
  const coverTenths = dayNum > UNITS.ZERO ? (max(available, UNITS.ZERO) * dayDen * B(10)) / dayNum : null;
  const daysOfCover = coverTenths === null ? null : formatUnits((coverTenths * FACTOR) / B(10), 1);
  const wholeDays = coverTenths === null ? null : Number(coverTenths / B(10));
  const stockoutDate = wholeDays === null || wholeDays > 730 ? null : new Date(Date.parse(opts.asOf) + wholeDays * 86_400_000).toISOString().slice(0, 10);
  const urgency: ForecastUrgency = wholeDays === null ? "idle" : available <= UNITS.ZERO ? "out" : wholeDays <= lead ? "critical" : wholeDays <= lead + opts.safetyDays ? "soon" : "ok";

  // The catalog cost is in the base currency, so it only prices a supplier who bills in it.
  const sameCurrency = !input.supplierCurrency || input.supplierCurrency === opts.baseCurrency;
  const unitPrice = input.supplierPrice ?? (sameCurrency ? input.costPrice : null);
  const { productId, sku, name, sold30d, sold90d, combo30d, lastYearNext, lastYearPrev, reserved, inDraft, reorderPoint, supplierId, supplierName, supplierSku, supplierCurrency } = input;
  const item: ForecastItem = {
    productId, sku, name, sold30d, sold90d, combo30d, lastYearNext, lastYearPrev, available: input.available, reserved, incoming: input.incoming, inDraft, reorderPoint,
    supplierId, supplierName, supplierSku, supplierCurrency, leadTimeDays: lead, leadTimeAssumed: input.leadTimeDays === null,
    dailyRate: formatUnits(roundUnits(divRound(dayNum, dayDen), 2), 2), seasonality: formatUnits(roundUnits(season, 2), 2), daysOfCover, stockoutDate,
    recommendedQty: formatUnits(recommended), unitPrice: unitPrice === null ? null : formatUnits(parseUnits(unitPrice)), priceCurrency: input.supplierCurrency ?? opts.baseCurrency,
    lineTotal: unitPrice === null ? null : formatUnits(lineGross(recommended, parseUnits(unitPrice), 2), 2), urgency, explanation: "",
  };
  return { ...item, explanation: forecastNote(item, opts) };
}

const trim = (v: string) => formatUnits(parseUnits(v));

/** Reason for one SKU, built from its own figures. */
export function forecastNote(i: Omit<ForecastItem, "explanation">, opts: ForecastOptions): string {
  if (i.urgency === "idle") {
    return parseUnits(i.recommendedQty) > UNITS.ZERO ? `No recent sales. ${i.recommendedQty} units bring stock back to the reorder point of ${i.reorderPoint}.` : "No recent sales, so nothing to order.";
  }
  const season = parseUnits(i.seasonality) === FACTOR ? "" : `, with last year's pattern applied (x${i.seasonality})`;
  const combo = parseUnits(i.combo30d) > UNITS.ZERO ? ` Products made from this item used ${trim(i.combo30d)} of these units in 30 days.` : "";
  const cover = i.urgency === "out" ? "It is out of stock now." : `${trim(i.available)} in stock lasts about ${i.daysOfCover} days.`;
  const lead = `${i.leadTimeDays} day lead time${i.leadTimeAssumed ? " (assumed)" : ""}`;
  const order = parseUnits(i.recommendedQty) > UNITS.ZERO
    ? `Order ${i.recommendedQty} to cover the ${lead}, ${opts.horizonDays} days ahead and ${opts.safetyDays} safety days${parseUnits(i.incoming) > UNITS.ZERO ? `, after ${trim(i.incoming)} already on order` : ""}.`
    : `Stock${parseUnits(i.incoming) > UNITS.ZERO ? ` plus ${trim(i.incoming)} on order` : ""} is enough for the ${lead}, ${opts.horizonDays} days ahead and ${opts.safetyDays} safety days.`;
  return `Sells about ${i.dailyRate} a day${season}.${combo} ${cover} ${order}`;
}

const RANK: Record<ForecastUrgency, number> = { out: 0, critical: 1, soon: 2, ok: 3, idle: 4 };
export type ForecastTotals = { skus: number; toOrder: number; out: number; critical: number; soon: number };

export function runForecast(inputs: readonly ForecastInput[], opts: ForecastOptions): { items: ForecastItem[]; totals: ForecastTotals } {
  const items = inputs.map((i) => forecastItem(i, opts)).sort((a, b) => RANK[a.urgency] - RANK[b.urgency] || Number(a.daysOfCover ?? 0) - Number(b.daysOfCover ?? 0) || (a.sku < b.sku ? -1 : 1));
  const count = (u: ForecastUrgency) => items.filter((i) => i.urgency === u).length;
  return { items, totals: { skus: items.length, toOrder: items.filter((i) => parseUnits(i.recommendedQty) > UNITS.ZERO).length, out: count("out"), critical: count("critical"), soon: count("soon") } };
}

export function forecastSummary(t: ForecastTotals, opts: Pick<ForecastOptions, "horizonDays">): string {
  if (t.skus === 0) return "No SKU sold in the last 90 days, so there is nothing to forecast.";
  return `${t.skus} SKUs checked for the next ${opts.horizonDays} days. ${t.toOrder} need an order: ${t.out} out of stock, ${t.critical} running out within the supplier lead time, ${t.soon} close behind.`;
}
