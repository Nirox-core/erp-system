import "server-only";

import { sql } from "drizzle-orm";

import { createCourierAdapter } from "@/adapters/courier";
import type { RateQuote } from "@/adapters/courier/types";
import { toCm, toKg, type DimensionUnit, type WeightUnit } from "@/lib/catalog/units";
import type { DbTx } from "@/lib/db";
import { parseUnits } from "@/lib/money/decimal";
import { fromDbAddress, type AddressDto } from "@/lib/orders/dto";

import { billableWeight, type BillableWeight, type BoxInput } from "./billable-weight";
import { isLiveCourierEnabled } from "./credentials";
import type { RateOptionDto, RateShopResult } from "./dto";
import { loadCourierRows, loadShippingRules } from "./queries";
import { orderShippingMode, type ShippingMode } from "./routing";
import { matchingRules, type ShipmentFacts, type ShippingRule } from "./rules";

/**
 * Rate shopping and rule evaluation for one order. Facts come from the database; the caller only
 * supplies cartons. Quotes are requested after the transaction closes. Carrier keys are readable
 * only by the leased worker, so a live account answers here with its fail-closed error.
 */
export type Courier = Awaited<ReturnType<typeof loadCourierRows>>[number];
export type ShippingContext = {
  orderId: string;
  mode: ShippingMode;
  channel: string;
  paymentType: "prepaid" | "cod" | "credit";
  isB2b: boolean;
  baseValue: string | null;
  codAmount: string;
  currency: string;
  destination: AddressDto;
  origin: AddressDto;
  couriers: Courier[];
  rules: ShippingRule[];
};

export type FormBox = { weight: string; length: string; width: string; height: string; contents: { orderItemId: string; quantity: string }[] };
export type ShipBox = BoxInput & { contents: FormBox["contents"] };

export function toShipBoxes(boxes: readonly FormBox[], weightUnit: WeightUnit, dimensionUnit: DimensionUnit): ShipBox[] {
  return boxes.map((b) => ({
    weightKg: toKg(b.weight, weightUnit),
    lengthCm: toCm(b.length, dimensionUnit),
    widthCm: toCm(b.width, dimensionUnit),
    heightCm: toCm(b.height, dimensionUnit),
    contents: b.contents,
  }));
}

export async function loadShippingContext(tx: DbTx, orderId: string): Promise<ShippingContext | null> {
  const rows = await tx.execute<{
    source: string;
    channel: string;
    shipping_mode: ShippingMode | null;
    payment_type: ShippingContext["paymentType"];
    b2b: boolean;
    base_value: string | null;
    grand_total: string;
    payment_status: string;
    currency: string;
    shipping_address: unknown;
    wh_address: unknown;
  }>(sql`
    select o.source, o.channel, o.shipping_mode, o.payment_type, o.b2b_account_id is not null as b2b, o.grand_total::text as grand_total,
      coalesce(o.base_grand_total, case when o.currency = o.base_currency then o.grand_total end)::text as base_value, o.payment_status, o.currency,
      o.shipping_address, w.address as wh_address
    from public.orders o left join public.warehouses w on w.tenant_id = o.tenant_id and w.id = o.warehouse_id
    where o.id = ${orderId}::uuid and o.deleted_at is null`);
  const o = rows[0];
  if (!o) return null;
  return {
    orderId,
    mode: orderShippingMode({ source: o.source, channel: o.channel, shippingMode: o.shipping_mode }),
    channel: o.channel,
    paymentType: o.payment_type,
    isB2b: o.b2b,
    baseValue: o.base_value,
    codAmount: o.payment_type === "cod" && o.payment_status !== "paid" ? o.grand_total : "0",
    currency: o.currency,
    destination: fromDbAddress(o.shipping_address),
    origin: fromDbAddress(o.wh_address),
    couriers: await loadCourierRows(tx),
    rules: await loadShippingRules(tx),
  };
}

export type AccountQuotes = { ok: true; weight: BillableWeight; quotes: RateQuote[] } | { ok: false; code: string };

export async function quoteCourier(ctx: ShippingContext, courier: Courier, boxes: readonly BoxInput[]): Promise<AccountQuotes> {
  const { postalCode, countryCode, region } = ctx.destination;
  if (!postalCode || !countryCode) return { ok: false, code: "address_incomplete" };
  const weight = billableWeight(boxes, courier.volumetric_divisor, courier.volumetric_unit);
  const adapter = createCourierAdapter(
    { provider: courier.provider, profile: courier.profile, region: courier.region, connectionId: courier.id, sandbox: courier.sandbox },
    { enabled: isLiveCourierEnabled(), auth: null }
  );
  const res = await adapter.getRates({
    // A warehouse without an address ships domestically as far as the quote is concerned.
    origin: { postalCode: ctx.origin.postalCode ?? postalCode, countryCode: ctx.origin.countryCode ?? countryCode },
    destination: { postalCode, countryCode, region },
    billableWeightKg: weight.billableKg,
    paymentMode: ctx.paymentType,
    codAmount: ctx.codAmount,
  });
  if (!res.ok) return { ok: false, code: res.error.code };
  return res.data.length ? { ok: true, weight, quotes: res.data } : { ok: false, code: "no_rates" };
}

const usable = (c: Courier) => (c.status === "connected" || c.status === "sandbox") && c.provider !== "manual_transport";

function facts(ctx: ShippingContext, boxes: readonly BoxInput[]): ShipmentFacts {
  return {
    channel: ctx.channel,
    paymentType: ctx.paymentType,
    isB2b: ctx.isB2b,
    orderValue: ctx.baseValue,
    country: ctx.destination.countryCode,
    region: ctx.destination.region,
    postalCode: ctx.destination.postalCode,
    billableWeightKg: (id) => {
      const c = ctx.couriers.find((x) => x.id === id);
      return c ? billableWeight(boxes, c.volumetric_divisor, c.volumetric_unit).billableKg : null;
    },
  };
}

const cheapest = (quotes: readonly RateQuote[]): RateQuote => quotes.reduce((a, b) => (parseUnits(b.amount) < parseUnits(a.amount) ? b : a));

export type Selection = { courier: Courier; quote: RateQuote; rule: ShippingRule | null };

/** Explicit account, or the first matching rule whose account can actually serve the parcel. */
export async function selectService(
  ctx: ShippingContext,
  boxes: readonly BoxInput[],
  choice: { courierConnectionId: string | null; serviceCode: string | null }
): Promise<Selection | { code: string }> {
  const candidates: { id: string; serviceCode: string | null; rule: ShippingRule | null }[] = choice.courierConnectionId
    ? [{ id: choice.courierConnectionId, serviceCode: choice.serviceCode, rule: null }]
    : matchingRules(ctx.rules, facts(ctx, boxes)).map((rule) => ({ id: rule.courierConnectionId, serviceCode: rule.serviceCode, rule }));
  let code = choice.courierConnectionId ? "connection_inactive" : "no_matching_rule";
  for (const c of candidates) {
    const courier = ctx.couriers.find((x) => x.id === c.id && usable(x));
    if (!courier) continue;
    const res = await quoteCourier(ctx, courier, boxes);
    if (!res.ok) {
      code = res.code;
      continue;
    }
    const quotes = c.serviceCode ? res.quotes.filter((q) => q.serviceCode === c.serviceCode) : res.quotes;
    if (quotes.length === 0) {
      code = "service_unavailable";
      continue;
    }
    return { courier, quote: cheapest(quotes), rule: c.rule };
  }
  return { code };
}

export async function shopRates(ctx: ShippingContext, boxes: readonly BoxInput[], showCost: boolean): Promise<RateShopResult> {
  if (ctx.mode === "marketplace_managed") return { shippingMode: ctx.mode, options: [], unavailable: [], matchedRule: null };
  const accounts = ctx.couriers.filter(usable);
  const results = await Promise.all(accounts.map(async (courier) => ({ courier, res: await quoteCourier(ctx, courier, boxes) })));
  const selected = await selectService(ctx, boxes, { courierConnectionId: null, serviceCode: null });
  const picked = "quote" in selected ? selected : null;
  const rows = results.flatMap(({ courier, res }) => (res.ok ? res.quotes.map((quote) => ({ courier, quote, weight: res.weight.billableKg })) : []));
  // Amounts in different currencies cannot be ranked against each other.
  const lowest = new Map<string, bigint>();
  for (const { quote } of rows) {
    const amount = parseUnits(quote.amount);
    const current = lowest.get(quote.currency);
    if (current === undefined || amount < current) lowest.set(quote.currency, amount);
  }
  const fastest = Math.min(...rows.map((r) => r.quote.maxDays));
  const options = rows.map(
    ({ courier, quote, weight }): RateOptionDto => ({
      connectionId: courier.id,
      provider: courier.provider,
      profile: courier.profile,
      sandbox: courier.sandbox,
      carrier: quote.carrier,
      serviceCode: quote.serviceCode,
      serviceName: quote.serviceName,
      billableWeightKg: weight,
      zone: quote.zone,
      minDays: quote.minDays,
      maxDays: quote.maxDays,
      estimatedDeliveryAt: quote.estimatedDeliveryAt,
      currency: quote.currency,
      amount: showCost ? quote.amount : null,
      codFee: showCost ? quote.codFee : null,
      cheapest: parseUnits(quote.amount) === lowest.get(quote.currency),
      fastest: quote.maxDays === fastest,
      recommended: picked?.courier.id === courier.id && picked.quote.serviceCode === quote.serviceCode,
    })
  );
  // Sorting by price would reveal the order of costs; the cheapest flag is the only price hint for other roles.
  options.sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.maxDays - b.maxDays || a.serviceCode.localeCompare(b.serviceCode));
  return {
    shippingMode: ctx.mode,
    options,
    unavailable: results.flatMap(({ courier, res }) => (res.ok ? [] : [{ connectionId: courier.id, provider: courier.provider, code: res.code }])),
    matchedRule: picked?.rule ? { id: picked.rule.id, name: picked.rule.name } : null,
  };
}
