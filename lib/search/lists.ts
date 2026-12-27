import "server-only";

import { CATALOG_ITEM_LIST, CATALOG_PRODUCT_LIST, INVENTORY_LIST, LEDGER_LIST } from "@/lib/catalog/queries";
import { DEAL_LIST, LEAD_LIST, QUOTATION_LIST } from "@/lib/crm/queries";
import { SHIPMENT_LIST } from "@/lib/logistics/queries";
import { CUSTOMER_LIST, INVOICE_LIST, ORDER_LIST } from "@/lib/orders/queries";
import { PURCHASE_ORDER_LIST, SUPPLIER_LIST } from "@/lib/procurement/queries";
import { FREIGHT_LIST, SETTLEMENT_LIST } from "@/lib/reconciliation/queries";

import type { ListSource } from "./engine";
import type { ListKey, ViewOf } from "./registry";
import { SearchInputError } from "./state";

const SOURCES = {
  orders: { main: ORDER_LIST },
  catalog_items: { main: CATALOG_ITEM_LIST },
  catalog_products: { main: CATALOG_PRODUCT_LIST },
  inventory: { main: INVENTORY_LIST },
  ledger: { main: LEDGER_LIST },
  quotations: { main: QUOTATION_LIST },
  invoices: { main: INVOICE_LIST },
  purchase_orders: { main: PURCHASE_ORDER_LIST },
  suppliers: { main: SUPPLIER_LIST },
  shipments: { main: SHIPMENT_LIST },
  crm: { leads: LEAD_LIST, customers: CUSTOMER_LIST, deals: DEAL_LIST },
  reconciliation: { settlements: SETTLEMENT_LIST, freight: FREIGHT_LIST },
} satisfies { [K in ListKey]: Record<ViewOf<K>, unknown> };

/** The row a list returns, e.g. `SearchRow<"crm", "deals">`. */
export type SearchRow<K extends ListKey, V extends ViewOf<K>> = (typeof SOURCES)[K][V & keyof (typeof SOURCES)[K]] extends { toDto: (...args: never[]) => infer Dto } ? Dto : never;

/** The list behind a key and view that came from the browser. */
export function listSource(listKey: ListKey, view: string): ListSource<Record<string, unknown>, unknown> {
  const views: Record<string, unknown> = SOURCES[listKey];
  if (!Object.hasOwn(views, view)) throw new SearchInputError("unknown_view", "view");
  return views[view] as ListSource<Record<string, unknown>, unknown>;
}
