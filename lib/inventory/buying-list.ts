/**
 * What to buy, and how much (pure, exact decimals). The facts per product and location come from app.buying_list_facts.
 * Combo orders arrive already split into their components.
 */
import type { ReplenishmentMode } from "../catalog/schemas.ts";
import { divRound, FACTOR, formatUnits, parseUnits } from "../money/decimal.ts";

export const UNASSIGNED_SUPPLIER = "Unassigned Supplier";
const ZERO = BigInt(0);

export type BuyingFacts = {
  productId: string;
  sku: string;
  name: string;
  uom: string;
  mode: ReplenishmentMode;
  trackExpiry: boolean;
  warehouseId: string;
  warehouseCode: string;
  demandQty: string;
  comboDemandQty: string;
  /** Associated items (boxes, tape) that open orders will use up. Never reserved, so it is counted against the stock. */
  packingDemandQty: string;
  reservedQty: string;
  orderCount: number;
  availableQty: string;
  expiredQty: string;
  onOrderQty: string;
  draftQty: string;
  reorderPoint: string;
  reorderQty: string | null;
  supplierId: string | null;
  supplierName: string | null;
  supplierSku: string | null;
  leadTimeDays: number | null;
  supplierCurrency: string | null;
  supplierPrice: string | null;
  unitCost: string | null;
};

type SuggestInput = Pick<
  BuyingFacts,
  "mode" | "demandQty" | "packingDemandQty" | "reservedQty" | "availableQty" | "onOrderQty" | "draftQty" | "reorderPoint" | "reorderQty"
>;

/**
 * Units to buy; "0" = nothing.
 * - buy_when_ordered: ordered units not yet reserved, less unexpired stock and units on open or draft purchase orders.
 * - keep_in_stock: once unexpired stock plus incoming units, less what open orders will use for packing, fall below the reorder point, the reorder quantity, or the
 *   shortfall when that is larger (or no quantity is set).
 */
export function suggestBuy(f: SuggestInput): string {
  const cover = parseUnits(f.availableQty) + parseUnits(f.onOrderQty) + parseUnits(f.draftQty);
  if (f.mode === "buy_when_ordered") {
    const need = parseUnits(f.demandQty) - parseUnits(f.reservedQty) - cover;
    return formatUnits(need > ZERO ? need : ZERO, 4);
  }
  const shortfall = parseUnits(f.reorderPoint) + parseUnits(f.packingDemandQty) - cover;
  if (shortfall <= ZERO) return formatUnits(ZERO, 4);
  const reorder = f.reorderQty === null ? ZERO : parseUnits(f.reorderQty);
  return formatUnits(reorder > shortfall ? reorder : shortfall, 4);
}

export type BuyingListLine = Omit<BuyingFacts, "supplierId" | "supplierName" | "supplierCurrency" | "supplierPrice" | "unitCost"> & {
  suggestedQty: string;
  /** Present only for roles that may see costs. */
  cost?: { supplierPrice: string | null; unitCost: string | null; lineTotal: string | null };
};

export type BuyingListGroup = {
  /** Null = no preferred supplier: the buyer picks one when drafting. */
  supplierId: string | null;
  supplierName: string;
  lines: BuyingListLine[];
  /** Present only for roles that may see costs. `estimatedTotal` covers the lines with a supplier price. */
  cost?: { currency: string | null; estimatedTotal: string; unpricedLines: number };
};

export type BuyingList = {
  buyWhenOrdered: BuyingListGroup[];
  keepInStock: BuyingListGroup[];
  /** More than 2,000 lines need buying; the rest shows once these are drafted. */
  truncated: boolean;
  costVisible: boolean;
};

function toLine(f: BuyingFacts, suggestedQty: string, costVisible: boolean): BuyingListLine {
  const { supplierPrice, unitCost } = f;
  // Explicit fields: a new cost fact can never slip into a line for warehouse staff.
  const line = {
    productId: f.productId, sku: f.sku, name: f.name, uom: f.uom, mode: f.mode, trackExpiry: f.trackExpiry, warehouseId: f.warehouseId, warehouseCode: f.warehouseCode,
    demandQty: f.demandQty, comboDemandQty: f.comboDemandQty, packingDemandQty: f.packingDemandQty, reservedQty: f.reservedQty, orderCount: f.orderCount, availableQty: f.availableQty, expiredQty: f.expiredQty,
    onOrderQty: f.onOrderQty, draftQty: f.draftQty, reorderPoint: f.reorderPoint, reorderQty: f.reorderQty, supplierSku: f.supplierSku, leadTimeDays: f.leadTimeDays,
  };
  if (!costVisible) return { ...line, suggestedQty };
  const lineTotal = supplierPrice === null ? null : formatUnits(divRound(parseUnits(supplierPrice) * parseUnits(suggestedQty), FACTOR), 4);
  return { ...line, suggestedQty, cost: { supplierPrice, unitCost, lineTotal } };
}

/** Suppliers by name, products without a preferred supplier last; lines keep the SKU order of the facts. */
function groupBySupplier(facts: readonly { f: BuyingFacts; qty: string }[], costVisible: boolean): BuyingListGroup[] {
  const groups = new Map<string | null, BuyingListGroup>();
  for (const { f, qty } of facts) {
    let group = groups.get(f.supplierId);
    if (!group) {
      group = { supplierId: f.supplierId, supplierName: f.supplierName ?? UNASSIGNED_SUPPLIER, lines: [] };
      if (costVisible) group.cost = { currency: f.supplierCurrency, estimatedTotal: "0.0000", unpricedLines: 0 };
      groups.set(f.supplierId, group);
    }
    const line = toLine(f, qty, costVisible);
    group.lines.push(line);
    if (group.cost) {
      if (line.cost?.lineTotal) group.cost.estimatedTotal = formatUnits(parseUnits(group.cost.estimatedTotal) + parseUnits(line.cost.lineTotal), 4);
      else group.cost.unpricedLines += 1;
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.supplierId === null ? 1 : b.supplierId === null ? -1 : a.supplierName.localeCompare(b.supplierName)
  );
}

export function buildBuyingList(facts: readonly BuyingFacts[], opts: { truncated: boolean; costVisible: boolean }): BuyingList {
  const needed = facts.map((f) => ({ f, qty: suggestBuy(f) })).filter((x) => /[1-9]/.test(x.qty));
  const bucket = (mode: ReplenishmentMode) => groupBySupplier(needed.filter((x) => x.f.mode === mode), opts.costVisible);
  return { buyWhenOrdered: bucket("buy_when_ordered"), keepInStock: bucket("keep_in_stock"), ...opts };
}
