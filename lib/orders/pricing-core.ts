/**
 * Pure (DB-free) document pricing: catalog prices + tax codes -> TaxEngine -> the exact line /
 * totals JSON that app.doc_validate_lines / app.doc_check_totals re-verify. Node-testable, so it
 * only imports relative `.ts` modules.
 *
 * Trust boundary: unit prices default to the catalog `selling_price`; the client may override a
 * price or discount only when `allowPriceOverride` (admin / ops). Tax codes for catalog lines come
 * from the product row, never from the client.
 */
import {
  currencyMinorUnits,
  formatUnits,
  isCurrencyExact,
  parseUnits,
  sumUnits,
} from "../money/decimal.ts";
import {
  computeDocumentTax,
  type TaxContext,
  type TaxLineResult,
  type TaxProfile,
  type TaxRateResolver,
  type TaxResult,
} from "../tax/engine.ts";

export type PricedProduct = {
  id: string;
  sku: string;
  name: string;
  hsnSac: string | null;
  uom: string;
  sellingPrice: string | null;
  taxCode: string | null;
};

export type PricingLineInput = {
  productId: string | null;
  description: string | null;
  quantity: string;
  unitPrice?: string;
  discount?: string;
  hsnSac: string | null;
  uom?: string;
  taxCode: string | null;
};

export type RpcLine = TaxLineResult & {
  product_id: string | null;
  description: string | null;
  hsn_sac: string | null;
  uom: string | null;
};

export type PricedDocument = {
  lines: RpcLine[];
  totals: TaxResult["totals"];
  supplyType: TaxResult["supplyType"];
  reverseCharge: boolean;
  breakdown: TaxResult["breakdown"];
  /** Lines charged the default rate because their tax code has no rate. Kept out of the RPC line JSON. */
  unknownTaxCodes: TaxResult["unknownTaxCodes"];
};

export type PricingErrorCode = "price_override" | "price_missing" | "product_missing" | "payment_mismatch";

export class PricingError extends Error {
  readonly code: PricingErrorCode;
  readonly detail: string;

  constructor(code: PricingErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.detail = detail;
    this.name = "PricingError";
  }
}

const ZERO = BigInt(0);

function sameAmount(a: string, b: string): boolean {
  return parseUnits(a) === parseUnits(b);
}

export function priceDocument(input: {
  profile: TaxProfile;
  context: TaxContext;
  products: ReadonlyMap<string, PricedProduct>;
  lines: readonly PricingLineInput[];
  allowPriceOverride: boolean;
  resolver?: TaxRateResolver;
}): PricedDocument {
  const { profile, context, products, lines, allowPriceOverride } = input;
  const decimals = currencyMinorUnits(context.currency);
  const meta: Omit<RpcLine, keyof TaxLineResult>[] = [];
  const taxLines = lines.map((line) => {
    if (line.productId) {
      const product = products.get(line.productId);
      if (!product) throw new PricingError("product_missing", "product_id");
      const unitPrice = line.unitPrice ?? product.sellingPrice;
      if (unitPrice === null || unitPrice === undefined) throw new PricingError("price_missing", "unit_price");
      const discount = line.discount ?? "0";
      if (!allowPriceOverride) {
        if (product.sellingPrice === null || !sameAmount(unitPrice, product.sellingPrice)) {
          throw new PricingError("price_override", "unit_price");
        }
        if (parseUnits(discount) !== ZERO) throw new PricingError("price_override", "discount");
      }
      meta.push({ product_id: product.id, description: null, hsn_sac: null, uom: null });
      return { quantity: line.quantity, unitPrice, discount, taxCode: product.taxCode };
    }
    if (!allowPriceOverride) throw new PricingError("price_override", "product_id");
    if (line.unitPrice === undefined) throw new PricingError("price_missing", "unit_price");
    meta.push({
      product_id: null,
      description: line.description,
      hsn_sac: line.hsnSac,
      uom: line.uom ?? "ea",
    });
    return { quantity: line.quantity, unitPrice: line.unitPrice, discount: line.discount ?? "0", taxCode: line.taxCode };
  });

  // Prices must be representable in the document currency (e.g. JPY has no minor unit).
  for (const l of taxLines) {
    if (!isCurrencyExact(parseUnits(l.unitPrice), context.currency) || !isCurrencyExact(parseUnits(l.discount), context.currency)) {
      throw new PricingError("price_missing", decimals === 0 ? "unit_price_whole" : "unit_price_precision");
    }
  }

  const result = computeDocumentTax(profile, context, taxLines, input.resolver);
  return {
    lines: result.lines.map((l, i) => ({ ...meta[i], ...l })),
    totals: result.totals,
    supplyType: result.supplyType,
    reverseCharge: result.reverseCharge,
    breakdown: result.breakdown,
    unknownTaxCodes: result.unknownTaxCodes,
  };
}

// ---------------------------------------------------------------------------
// Split payments (mirrors app.rpc_pos_checkout; the database re-checks every rule)
// ---------------------------------------------------------------------------
export type SplitPaymentInput = { method: string; amount: string; tendered?: string };

export type SplitPaymentResult = { paid: string; changeDue: string };

export function validateSplitPayments(
  grandTotal: string,
  payments: readonly SplitPaymentInput[],
  currency: string
): SplitPaymentResult {
  if (payments.length === 0) throw new PricingError("payment_mismatch", "payments_total");
  let cashLines = 0;
  let change = ZERO;
  const amounts: bigint[] = [];
  for (const p of payments) {
    const amount = parseUnits(p.amount);
    if (amount <= ZERO || !isCurrencyExact(amount, currency)) throw new PricingError("payment_mismatch", "payments_total");
    if (p.method === "cash") {
      cashLines += 1;
      if (p.tendered !== undefined) {
        const tendered = parseUnits(p.tendered);
        if (tendered < amount || !isCurrencyExact(tendered, currency)) {
          throw new PricingError("payment_mismatch", "cash_tendered");
        }
        change = tendered - amount;
      }
    } else if (p.tendered !== undefined) {
      throw new PricingError("payment_mismatch", "method");
    }
    amounts.push(amount);
  }
  if (cashLines > 1) throw new PricingError("payment_mismatch", "method");
  const paid = sumUnits(amounts);
  if (paid !== parseUnits(grandTotal)) throw new PricingError("payment_mismatch", "payments_total");
  const decimals = currencyMinorUnits(currency);
  return { paid: formatUnits(paid, decimals), changeDue: formatUnits(change, decimals) };
}

// ---------------------------------------------------------------------------
// Numbering (mirrors app.doc_next_number; the database owns the counter)
// ---------------------------------------------------------------------------
export function formatDocumentNumber(prefix: string, n: number | bigint, padding: number): string {
  const digits = BigInt(n).toString();
  if (BigInt(n) < BigInt(1)) throw new RangeError("document number must be positive");
  return prefix + digits.padStart(Math.max(padding, digits.length), "0");
}
