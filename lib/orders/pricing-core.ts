/**
 * Pure (DB-free) document pricing: catalog prices + tax codes -> TaxEngine -> the exact line /
 * totals JSON that app.doc_validate_lines / app.doc_check_totals re-verify. Node-testable, so it
 * only imports relative `.ts` modules.
 *
 * Trust boundary: unit prices default to the catalog `selling_price`; the client may override a
 * price or discount only when `allowPriceOverride` (admin / ops); the price of a service is agreed per
 * bill, so anyone may set it. The tax code of a line is its product's, that of the goods for a service
 * taxed like them, or another configured code when `allowTaxOverride`; a rate is never input.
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
  knownTaxCode,
  normalizeTaxCode,
  regimeUsesTaxCodes,
  resolveLineRate,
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
  itemKind: string;
  isTransportService: boolean;
  serviceTaxMode: string;
};

export type PricingLineInput = {
  productId: string | null;
  description: string | null;
  quantity: string;
  unitPrice?: string;
  discount?: string;
  hsnSac: string | null;
  uom?: string;
  /** Use this code instead of the product's, with a reason if there is one. */
  taxCode: string | null;
  taxReason: string | null;
};

/** Saved in document_tax_notes with the line. */
export type RpcTaxNote =
  | { kind: "fallback" }
  /** `from_*`: the code and rate the line had without the change (for the audit row; the database does not read them). */
  | { kind: "override"; reason: string | null; from_code: string; from_rate: string };

export type RpcLine = TaxLineResult & {
  product_id: string | null;
  description: string | null;
  hsn_sac: string | null;
  uom: string | null;
  /** The code the line was taxed with, spelled as in the tenant's table when it is there. */
  tax_code: string | null;
  tax_note: RpcTaxNote | null;
};

export type PricedDocument = {
  lines: RpcLine[];
  totals: TaxResult["totals"];
  supplyType: TaxResult["supplyType"];
  reverseCharge: boolean;
  breakdown: TaxResult["breakdown"];
};

export type PricingErrorCode =
  | "price_override"
  | "price_missing"
  | "product_missing"
  | "payment_mismatch"
  | "tax_override"
  | "tax_code_unknown"
  | "tax_code_save"
  | "tax_code_conflict";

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

/** A line without a product is a service when its code is a SAC (chapter 99). SQL twin: app.doc_goods_tax. */
export function isServiceLine(itemKind: string | null | undefined, hsnSac: string | null): boolean {
  return itemKind ? itemKind === "service" : !!hsnSac?.startsWith("99");
}

/** Highest rate among the goods of a document and the code of the first line that has it; null when it has only services. */
export function highestGoodsTax<T extends { service: boolean; rate: string }>(lines: readonly T[]): T | null {
  let best: T | null = null;
  for (const l of lines) if (!l.service && (best === null || parseUnits(l.rate) > parseUnits(best.rate))) best = l;
  return best;
}

export function priceDocument(input: {
  profile: TaxProfile;
  context: TaxContext;
  products: ReadonlyMap<string, PricedProduct>;
  lines: readonly PricingLineInput[];
  allowPriceOverride: boolean;
  allowTaxOverride: boolean;
  resolver?: TaxRateResolver;
}): PricedDocument {
  const { profile, context, products, lines, allowPriceOverride } = input;
  const decimals = currencyMinorUnits(context.currency);
  const meta: Omit<RpcLine, keyof TaxLineResult>[] = [];
  const usesCodes = regimeUsesTaxCodes(profile.regime);
  const rateOf = (code: string | null) => (code || profile.config.default_rate !== undefined ? resolveLineRate(profile, code) : "0");
  const taxFor = (line: PricingLineInput, own: string | null): Pick<RpcLine, "tax_code" | "tax_note"> => {
    const spelled = own && (knownTaxCode(profile, own) ?? own);
    if (line.taxCode === null) return { tax_code: spelled, tax_note: null };
    if (!input.allowTaxOverride) throw new PricingError("tax_override", "tax_code");
    const code = knownTaxCode(profile, line.taxCode);
    if (code === null) throw new PricingError("tax_code_unknown", "tax_code");
    return { tax_code: code, tax_note: { kind: "override", reason: line.taxReason, from_code: spelled ?? "", from_rate: "" } };
  };
  const taxLines = lines.map((line) => {
    if (line.productId) {
      const product = products.get(line.productId);
      if (!product) throw new PricingError("product_missing", "product_id");
      const unitPrice = line.unitPrice ?? product.sellingPrice;
      if (unitPrice === null || unitPrice === undefined) throw new PricingError("price_missing", "unit_price");
      const discount = line.discount ?? "0";
      if (!allowPriceOverride) {
        if (product.itemKind !== "service" && (product.sellingPrice === null || !sameAmount(unitPrice, product.sellingPrice))) {
          throw new PricingError("price_override", "unit_price");
        }
        if (parseUnits(discount) !== ZERO) throw new PricingError("price_override", "discount");
      }
      const tax = taxFor(line, product.taxCode);
      meta.push({ product_id: product.id, description: null, hsn_sac: null, uom: null, ...tax });
      return { quantity: line.quantity, unitPrice, discount, taxCode: tax.tax_code };
    }
    if (!allowPriceOverride) throw new PricingError("price_override", "product_id");
    if (line.unitPrice === undefined) throw new PricingError("price_missing", "unit_price");
    const tax = taxFor(line, null);
    meta.push({
      product_id: null,
      description: line.description,
      hsn_sac: line.hsnSac,
      uom: line.uom ?? "ea",
      ...tax,
    });
    return { quantity: line.quantity, unitPrice: line.unitPrice, discount: line.discount ?? "0", taxCode: tax.tax_code };
  });

  // A service taxed like the goods takes their highest rate; a document with only services uses its own code.
  if (usesCodes) {
    const of = (l: PricingLineInput) => (l.productId ? products.get(l.productId) : undefined);
    const goods = highestGoodsTax(
      lines.flatMap((l, i) => {
        const service = isServiceLine(of(l)?.itemKind, l.hsnSac);
        return service ? [] : [{ service, rate: rateOf(meta[i].tax_code), code: meta[i].tax_code }];
      })
    );
    lines.forEach((l, i) => {
      const product = of(l);
      const follows = goods !== null && product?.itemKind === "service" && product.serviceTaxMode === "same_as_goods";
      const code = follows ? goods.code && knownTaxCode(profile, goods.code) : null;
      const note = meta[i].tax_note;
      if (note?.kind === "override") {
        if (follows) note.from_code = code ?? "";
        note.from_rate = follows ? goods.rate : rateOf(note.from_code || null);
      } else if (follows) {
        meta[i].tax_code = code;
        taxLines[i].taxCode = code;
      }
    });
  }

  // Prices must be representable in the document currency (e.g. JPY has no minor unit).
  for (const l of taxLines) {
    if (!isCurrencyExact(parseUnits(l.unitPrice), context.currency) || !isCurrencyExact(parseUnits(l.discount), context.currency)) {
      throw new PricingError("price_missing", decimals === 0 ? "unit_price_whole" : "unit_price_precision");
    }
  }

  const result = computeDocumentTax(profile, context, taxLines, input.resolver);
  for (const { index } of result.unknownTaxCodes) meta[index].tax_note = { kind: "fallback" };
  if (result.reverseCharge || result.supplyType === "export" || input.resolver) {
    for (const m of meta) if (m.tax_note?.kind === "override") m.tax_note.from_rate = "0";
  }
  return {
    lines: result.lines.map((l, i) => ({ ...meta[i], ...l })),
    totals: result.totals,
    supplyType: result.supplyType,
    reverseCharge: result.reverseCharge,
    breakdown: result.breakdown,
  };
}

/** What the audit row of a saved document says about its tax. Empty when every line uses its own code. */
export function taxNotesForAudit(lines: readonly Pick<RpcLine, "tax_code" | "tax_note" | "tax_rate">[]) {
  return lines.flatMap((l, i) =>
    l.tax_note
      ? [
          {
            line_no: i + 1,
            kind: l.tax_note.kind,
            tax_code: l.tax_code ?? "",
            tax_rate: l.tax_rate,
            ...(l.tax_note.kind === "override"
              ? {
                  old_tax_code: l.tax_note.from_code,
                  old_tax_rate: l.tax_note.from_rate,
                  ...(l.tax_note.reason ? { reason: l.tax_note.reason } : {}),
                }
              : {}),
          },
        ]
      : []
  );
}

export type TaxOverride = { productId: string | null; taxCode: string; reason: string | null };

/**
 * True when every requested override is one a manager already saved on the quotation (each saved one counts once),
 * so a sales rep can edit the rest of it. SQL twin: app.quote_tax_override_guard.
 */
export function keepsSavedOverrides(requested: readonly TaxOverride[], saved: readonly TaxOverride[]): boolean {
  const key = (o: TaxOverride) => JSON.stringify([o.productId, normalizeTaxCode(o.taxCode), o.reason]);
  const left = saved.map(key);
  return requested.every((o) => {
    const at = left.indexOf(key(o));
    if (at < 0) return false;
    left.splice(at, 1);
    return true;
  });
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
