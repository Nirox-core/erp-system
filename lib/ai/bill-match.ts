/** Matches supplier bill lines to the catalog and compares prices. Exact decimals, no model. Pure. */
import { UNITS, absUnits, divRound, formatUnits, lineGross, parseUnits, roundUnits, sumUnits } from "../money/decimal.ts";
import type { BillExtraction, BillLine } from "./contracts.ts";

export type BillProduct = { productId: string; sku: string; name: string; barcode: string | null; isBundle: boolean; costPrice: string | null };
export type SupplierLink = { productId: string; supplierSku: string | null; defaultPrice: string | null };
export type PriceComparison = {
  /** What the bill price was compared with. */
  against: "supplier_price" | "catalog_cost"; previous: string; change: string; changePct: string | null; direction: "increase" | "decrease" | "same"; significant: boolean;
};
export type BillMatch = { productId: string; sku: string; name: string; by: "supplier_sku" | "sku" | "barcode" | "name" | "similar_name"; needsReview: boolean };
export type MatchedBillLine = BillLine & { lineNo: number; lineTotal: string; match: BillMatch | null; unmatchedReason: "no_match" | "bundle" | "duplicate" | null; priceChecks: PriceComparison[]; priceIncrease: boolean };

/** An increase of 10% or more is flagged as significant. */
const SIGNIFICANT_PCT = BigInt(10) * UNITS.FACTOR;
const norm = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const code = (v: string | null) => (v ?? "").toLowerCase().replace(/\s+/g, "");

export function comparePrice(billed: string, previous: string, against: PriceComparison["against"]): PriceComparison {
  const now = parseUnits(billed);
  const old = parseUnits(previous);
  const change = now - old;
  const pct = old > UNITS.ZERO ? divRound(change * BigInt(100) * UNITS.FACTOR, old) : null;
  return {
    against, previous: formatUnits(old), change: formatUnits(change), changePct: pct === null ? null : formatUnits(roundUnits(pct, 1), 1),
    direction: change > UNITS.ZERO ? "increase" : change < UNITS.ZERO ? "decrease" : "same", significant: change > UNITS.ZERO && (pct === null || pct >= SIGNIFICANT_PCT),
  };
}

const words = (normalised: string): ReadonlySet<string> => new Set(normalised.split(" ").filter((w) => w.length > 1));
/** Comparison forms of a product, worked out once per bill: a long bill meets thousands of products. */
type Indexed = { product: BillProduct; sku: string; barcode: string; name: string; words: ReadonlySet<string> };
const indexed = (product: BillProduct): Indexed => {
  const name = norm(product.name);
  return { product, sku: code(product.sku), barcode: code(product.barcode), name, words: words(name) };
};

function similar(x: ReadonlySet<string>, y: ReadonlySet<string>): boolean {
  if (x.size < 2 || y.size < 2) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared * 10 >= Math.min(x.size, y.size) * 8 && shared * 10 >= Math.max(x.size, y.size) * 5;
}

/** Only an unambiguous hit counts; two candidates leave the line for a person to match. */
const only = <T>(found: T[]): T | null => (found.length === 1 ? found[0] : null);

function findMatch(line: BillLine, products: readonly Indexed[], links: readonly SupplierLink[]): { product: BillProduct; by: BillMatch["by"] } | null {
  const ref = code(line.sku);
  if (ref) {
    const link = only(links.filter((l) => code(l.supplierSku) === ref));
    const linked = link && products.find((p) => p.product.productId === link.productId);
    if (linked) return { product: linked.product, by: "supplier_sku" };
    const bySku = only(products.filter((p) => p.sku === ref));
    if (bySku) return { product: bySku.product, by: "sku" };
    const byBarcode = only(products.filter((p) => p.barcode === ref));
    if (byBarcode) return { product: byBarcode.product, by: "barcode" };
  }
  const description = norm(line.description);
  const byName = only(products.filter((p) => p.name === description));
  if (byName) return { product: byName.product, by: "name" };
  const described = words(description);
  const close = only(products.filter((p) => similar(p.words, described)));
  return close ? { product: close.product, by: "similar_name" } : null;
}

export function matchBill(
  bill: BillExtraction,
  products: readonly BillProduct[],
  links: readonly SupplierLink[],
  currencies: { bill: string; base: string; supplier: string | null }
): { lines: MatchedBillLine[]; linesTotal: string; subtotalMatches: boolean | null } {
  const catalog = products.map(indexed);
  const used = new Set<string>();
  const lines = bill.lines.map((line, i): MatchedBillLine => {
    const total = lineGross(parseUnits(line.quantity), parseUnits(line.unitPrice), 2);
    const row = { ...line, lineNo: i + 1, lineTotal: formatUnits(total, 2) };
    const hit = findMatch(line, catalog, links);
    if (!hit) return { ...row, match: null, unmatchedReason: "no_match", priceChecks: [], priceIncrease: false };
    // A combo is assembled here, never bought.
    if (hit.product.isBundle) return { ...row, match: null, unmatchedReason: "bundle", priceChecks: [], priceIncrease: false };
    const { productId, sku, name, costPrice } = hit.product;
    const supplierPrice = links.find((l) => l.productId === productId)?.defaultPrice ?? null;
    const priceChecks: PriceComparison[] = [];
    // Prices in different currencies are not comparable, so those checks are left out.
    if (supplierPrice && currencies.supplier === currencies.bill) priceChecks.push(comparePrice(line.unitPrice, supplierPrice, "supplier_price"));
    if (costPrice && currencies.base === currencies.bill) priceChecks.push(comparePrice(line.unitPrice, costPrice, "catalog_cost"));
    const repeated = used.has(productId);
    used.add(productId);
    return {
      ...row, match: { productId, sku, name, by: hit.by, needsReview: hit.by === "similar_name" }, unmatchedReason: repeated ? "duplicate" : null,
      priceChecks, priceIncrease: priceChecks.some((c) => c.direction === "increase"),
    };
  });
  const sum = sumUnits(lines.map((l) => parseUnits(l.lineTotal)));
  // One currency unit of tolerance for per-line rounding on the bill.
  const subtotalMatches = bill.subtotal === null ? null : absUnits(sum - parseUnits(bill.subtotal)) <= UNITS.FACTOR;
  return { lines, linesTotal: formatUnits(sum, 2), subtotalMatches };
}
