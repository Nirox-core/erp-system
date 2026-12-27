/**
 * Order upload from CSV files: the generic sheet for My stores, and Flipkart / Amazon order exports. Pure and node-testable;
 * the server action supplies the catalog, stock and existing order numbers.
 *
 *   parseOrderImport()    file -> orders (rows with the same order number are one order), with the problems of every row
 *   evaluateOrderImport() + SKU, stock (counted down through the whole file) and duplicate checks
 *
 * Rules:
 *   - A cell that starts with = + - @ is refused. Only a phone number may start with "+".
 *   - Money and quantities stay decimal strings (lib/money/decimal.ts).
 *   - Header names of marketplace files are matched without case, dashes or underscores; columns we do not use are not read.
 *   - Marketplace rows that are cancelled, already shipped, returned or fulfilled by the marketplace are left out, visibly.
 *   - Marketplace prices are what the buyer pays (tax included). Amazon's item-price is the total of the line.
 */
import { CONTROL_CHARS, CsvParseFailure, FORMULA_START, parseCsv } from "../catalog/csv-import.ts";
import { currencyUnit, formatUnits, isCurrencyExact, lineGross, currencyMinorUnits, parseUnits, SCALE } from "../money/decimal.ts";
import { gstStateCode } from "../tax/eway-bill.ts";
import type { TaxRegime } from "../tax/engine.ts";

export const ORDER_IMPORT_PRESETS = ["generic", "flipkart", "amazon"] as const;
export type OrderImportPreset = (typeof ORDER_IMPORT_PRESETS)[number];
export const isOrderImportPreset = (v: unknown): v is OrderImportPreset => (ORDER_IMPORT_PRESETS as readonly unknown[]).includes(v);

export const ORDER_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const ORDER_IMPORT_MAX_ROWS = 500;
export const ORDER_IMPORT_MAX_LINES = 200;
/** Room for ":o500:stk" in the keys of the single orders. */
export const ORDER_IMPORT_KEY = /^[A-Za-z0-9][A-Za-z0-9:_-]{7,79}$/;

export const GENERIC_ORDER_HEADERS = [
  "order_ref", "order_date", "customer_name", "customer_phone", "shipping_address", "city", "state", "postal_code",
  "payment_type", "sku", "quantity", "unit_price", "discount",
] as const;

type Field =
  | "order_ref" | "line_id" | "order_date" | "customer_name" | "buyer_name" | "customer_phone" | "shipping_address" | "address_2" | "address_3"
  | "city" | "state" | "postal_code" | "country" | "payment_type" | "is_cod" | "sku" | "quantity" | "unit_price" | "line_total" | "discount"
  | "shipping_fee" | "shipping_discount" | "status" | "fulfilment" | "currency";

/** Normalised header -> field. The first alias of a field that the file has wins. */
const ALIASES: Record<Exclude<OrderImportPreset, "generic">, Partial<Record<Field, readonly string[]>>> = {
  flipkart: {
    order_ref: ["order id", "order no", "order number"],
    line_id: ["order item id", "orderitem id", "item id"],
    order_date: ["order date", "ordered on", "order placed on", "order created on"],
    customer_name: ["buyer name", "customer name", "shipping name", "ship to name", "delivery name"],
    customer_phone: ["phone no", "phone", "phone number", "buyer phone", "shipping phone", "mobile"],
    shipping_address: ["address line 1", "shipping address line 1", "shipping address", "delivery address", "address"],
    address_2: ["address line 2", "shipping address line 2"],
    city: ["city", "shipping city", "ship city", "delivery city"],
    state: ["state", "shipping state", "ship state", "delivery state"],
    postal_code: ["pin code", "pincode", "shipping pincode", "shipping pin code", "delivery pincode", "postal code", "zip"],
    payment_type: ["payment mode", "payment type", "payment method"],
    sku: ["sku", "seller sku", "sku id", "seller sku id"],
    quantity: ["quantity", "qty", "item quantity"],
    unit_price: ["selling price per item", "selling price", "price per unit", "unit price"],
    line_total: ["total price", "invoice amount", "total selling price"],
    discount: ["discount", "seller discount"],
    status: ["order state", "order status", "order item status", "status"],
    fulfilment: ["fulfilment type", "fulfillment type", "fulfilment source", "fulfillment source"],
    currency: ["currency"],
  },
  amazon: {
    order_ref: ["order id", "amazon order id"],
    line_id: ["order item id"],
    order_date: ["purchase date"],
    customer_name: ["recipient name"],
    buyer_name: ["buyer name"],
    customer_phone: ["ship phone number", "buyer phone number"],
    shipping_address: ["ship address 1"],
    address_2: ["ship address 2"],
    address_3: ["ship address 3"],
    city: ["ship city"],
    state: ["ship state"],
    postal_code: ["ship postal code"],
    country: ["ship country"],
    payment_type: ["payment method", "payment mode"],
    is_cod: ["is cod"],
    sku: ["sku"],
    quantity: ["quantity purchased", "quantity"],
    line_total: ["item price"],
    discount: ["item promotion discount"],
    shipping_fee: ["shipping price"],
    shipping_discount: ["ship promotion discount", "shipping promotion discount"],
    status: ["order status", "item status"],
    fulfilment: ["fulfillment channel", "fulfilment channel"],
    currency: ["currency"],
  },
};

export type OrderImportFileCode = "empty" | "unterminated_quote" | "too_many_rows" | "binary" | "unknown_column" | "missing_column" | "duplicate_column";
export class OrderImportFileFailure extends Error {
  readonly code: OrderImportFileCode;
  readonly column: string | null;
  constructor(code: OrderImportFileCode, column: string | null = null) {
    super(`order file refused: ${code}`);
    this.name = "OrderImportFileFailure";
    this.code = code;
    this.column = column;
  }
}

/** `row` is the line number people see in a spreadsheet (the header is row 1). */
export type OrderImportIssue = { row: number; field: string | null; code: string };
export type OrderImportSkip = { row: number; ref: string; reason: "cancelled" | "already_shipped" | "returned" | "marketplace_fulfilled" };
export type ParsedOrderLine = {
  row: number;
  lineId: string | null;
  sku: string;
  quantity: string;
  /** Null: use the catalog price (generic files only). */
  unitPrice: string | null;
  /** Set instead of unitPrice when the file has only the total of the line. */
  lineTotal: string | null;
  discount: string;
};
export type ParsedOrder = {
  ref: string;
  rows: number[];
  /** Calendar day in the workspace's time zone, or an exact time when the file has one; both null means now. */
  orderDate: string | null;
  placedAt: string | null;
  customerName: string | null;
  customerPhone: string | null;
  address: { line1: string | null; line2: string | null; city: string | null; region: string | null; postalCode: string | null; countryCode: string | null };
  paymentType: "prepaid" | "cod";
  currency: string | null;
  lines: ParsedOrderLine[];
  /** What the buyer paid for shipping, all rows of the order together (Amazon); null when nothing. */
  shippingFee: string | null;
};
export type OrderImportParse = {
  preset: OrderImportPreset;
  totalRows: number;
  orders: ParsedOrder[];
  skipped: OrderImportSkip[];
  errors: OrderImportIssue[];
  warnings: OrderImportIssue[];
};

/** Checked before any pattern runs on a cell, so a hostile file can't keep the server busy. */
const MAX_COLUMNS = 300;
const MAX_HEADER_CHARS = 200;
const MAX_CELL_CHARS = 2000;
/** One line of an upload, before tax. 200 such lines still fit the money columns. */
const MAX_LINE_AMOUNT = BigInt(20_000_000);
const normalizeHeader = (h: string): string => h.trim().toLowerCase().replace(/[\s_-]+/g, " ").replace(/[.:]+$/, "");
const MAX_LENGTH: Partial<Record<Field, number>> = {
  order_ref: 120, line_id: 120, customer_name: 200, buyer_name: 200, shipping_address: 400, address_2: 200, address_3: 200, city: 100, state: 100, postal_code: 20, sku: 120,
};

function resolveColumns(preset: OrderImportPreset, header: readonly string[]): Map<Field, number> {
  const columns = new Map<Field, number>();
  const long = header.length > MAX_COLUMNS ? MAX_COLUMNS : header.findIndex((h) => h.length > MAX_HEADER_CHARS);
  if (long >= 0) throw new OrderImportFileFailure("unknown_column", header[long].slice(0, 60) || `#${long + 1}`);
  if (preset === "generic") {
    header.forEach((raw, i) => {
      const name = raw.trim().toLowerCase();
      if (!(GENERIC_ORDER_HEADERS as readonly string[]).includes(name)) throw new OrderImportFileFailure("unknown_column", name.slice(0, 60) || `#${i + 1}`);
      if (columns.has(name as Field)) throw new OrderImportFileFailure("duplicate_column", name);
      columns.set(name as Field, i);
    });
    for (const name of GENERIC_ORDER_HEADERS) if (!columns.has(name)) throw new OrderImportFileFailure("missing_column", name);
    return columns;
  }
  const names = header.map(normalizeHeader);
  for (const [field, aliases] of Object.entries(ALIASES[preset]) as [Field, readonly string[]][]) {
    const alias = aliases.find((a) => names.includes(a));
    if (alias === undefined) continue;
    if (names.indexOf(alias) !== names.lastIndexOf(alias)) throw new OrderImportFileFailure("duplicate_column", alias);
    columns.set(field, names.indexOf(alias));
  }
  for (const field of ["order_ref", "sku", "quantity"] as const) {
    if (!columns.has(field)) throw new OrderImportFileFailure("missing_column", ALIASES[preset][field]?.[0] ?? field);
  }
  if (!columns.has("unit_price") && !columns.has("line_total")) {
    throw new OrderImportFileFailure("missing_column", ALIASES[preset][preset === "amazon" ? "line_total" : "unit_price"]?.[0] ?? "price");
  }
  return columns;
}

/** Excel's and Flipkart's text markers: '0123, '+91..., "SKU:ABC". What is left is checked for formulas. */
function unwrap(raw: string, field: Field, preset: OrderImportPreset): string {
  let v = raw.trim();
  if (/^'[=+\-@\d]/.test(v) || (preset === "flipkart" && v.startsWith("'"))) v = v.slice(1).trim();
  if (preset === "flipkart" && field === "sku") v = v.replace(/^"+|"+$/g, "").replace(/^sku:\s*/i, "").trim();
  return v;
}

const PHONE = /^[0-9+() -]{3,24}$/;
/** The only cells that may start with "+". Amazon writes "+91 98000 00000 ext. 123"; there is nothing in it a spreadsheet can run. */
const PLUS_PHONE = /^\+[0-9() -]{3,24}( ext\. ?[0-9]{1,8})?$/i;
const DECIMAL = /^\d{1,10}(\.\d{1,4})?$/;
const GROUPED = /^(?:₹|rs\.?|inr)?\s*((?:\d{1,3}(?:,\d{2,3})*,\d{3}|\d+)(?:\.\d+)?)$/i;
/** Marketplace exports print "₹1,299.00"; a generic file must hold plain decimals. */
function plainDecimal(value: string, preset: OrderImportPreset): string | null {
  const v = preset === "generic" ? value : (GROUPED.exec(value)?.[1].replaceAll(",", "") ?? value);
  if (!DECIMAL.test(v)) return null;
  return formatUnits(parseUnits(v));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function calendarDay(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}
/** Day first where a date is written with numbers only (31/12/2026), as Indian marketplaces and spreadsheets do. */
export function parseOrderDate(value: string): { orderDate: string } | { placedAt: string } | null {
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s?(Z|[+-]\d{2}:?\d{2})$/i.test(v)) {
    if (calendarDay(Number(v.slice(0, 4)), Number(v.slice(5, 7)), Number(v.slice(8, 10))) === null) return null;
    const at = new Date(v.replace(" ", "T").replace(/\s/g, "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    return Number.isNaN(at.getTime()) ? null : { placedAt: at.toISOString() };
  }
  const time = "(?:[T ,]+\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:\\s?[ap]m)?)?$";
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  let m = new RegExp(`^(\\d{4})-(\\d{1,2})-(\\d{1,2})${time}`, "i").exec(v);
  let day = m ? calendarDay(Number(m[1]), Number(m[2]), Number(m[3])) : null;
  if (!m && (m = new RegExp(`^(\\d{1,2})[/.-](\\d{1,2})[/.-](\\d{4})${time}`, "i").exec(v))) day = calendarDay(Number(m[3]), Number(m[2]), Number(m[1]));
  if (!m && (m = new RegExp(`^(\\d{1,2})[ -]([a-z]{3,9})[ ,-]+(\\d{4})${time}`, "i").exec(v)) && month(m[2])) day = calendarDay(Number(m[3]), month(m[2]), Number(m[1]));
  if (!m && (m = new RegExp(`^([a-z]{3,9}) (\\d{1,2}),? (\\d{4})${time}`, "i").exec(v)) && month(m[1])) day = calendarDay(Number(m[3]), month(m[1]), Number(m[2]));
  return day ? { orderDate: day } : null;
}

const COD = new Set(["cod", "cash on delivery", "cashondelivery", "postpaid", "pay on delivery"]);
const PREPAID = new Set(["prepaid", "paid", "online", "upi", "card", "credit card", "debit card", "net banking", "netbanking", "wallet", "bank transfer"]);
function paymentType(value: string | null, isCod: string | null, preset: OrderImportPreset): "prepaid" | "cod" | null {
  if (isCod !== null) {
    if (["true", "yes", "y", "1", "cod"].includes(isCod.toLowerCase())) return "cod";
    if (!["false", "no", "n", "0"].includes(isCod.toLowerCase())) return null;
    return "prepaid";
  }
  if (value === null) return "prepaid";
  const v = value.toLowerCase().replace(/[\s_-]+/g, " ");
  if (COD.has(v)) return "cod";
  // Amazon writes "Other" for everything that is not cash on delivery.
  return PREPAID.has(v) || (preset === "amazon" && v === "other") ? "prepaid" : null;
}

function skipReason(status: string | null, fulfilment: string | null): OrderImportSkip["reason"] | null {
  const f = fulfilment?.toLowerCase().replace(/[\s_-]+/g, " ") ?? "";
  if (["amazon", "afn", "fba", "fbf", "fa", "fulfilled by flipkart", "flipkart fulfilment", "flipkart fulfillment"].includes(f)) return "marketplace_fulfilled";
  const s = status?.toLowerCase().replace(/[\s_-]+/g, " ") ?? "";
  if (/cancel/.test(s)) return "cancelled";
  if (/\breturn|\brto\b/.test(s)) return "returned";
  if (/^(shipped|delivered|dispatched|in transit|out for delivery|picked up|pickup complete)/.test(s)) return "already_shipped";
  return null;
}

/** Order-level fields: a later row of the same order may leave them empty, or repeat them. */
const SHARED = [
  "order_date", "customer_name", "buyer_name", "customer_phone", "shipping_address", "address_2", "address_3", "city", "state", "postal_code", "country",
  "payment_type", "is_cod", "currency",
] as const satisfies readonly Field[];

function splitAddress(value: string): [string, string | null] {
  if (value.length <= 200) return [value, null];
  const head = value.slice(0, 201);
  const at = Math.max(head.lastIndexOf(", ") + 1, head.lastIndexOf(" "));
  return at > 0 && value.length - at <= 201 ? [value.slice(0, at).trim(), value.slice(at).trim()] : [value.slice(0, 200), value.slice(200)];
}

/** `today`: the workspace's calendar day; orders from the future are refused. Throws OrderImportFileFailure. */
export function parseOrderImport(text: string, preset: OrderImportPreset, today: string): OrderImportParse {
  let records: string[][];
  const rowNumbers: number[] = [];
  try {
    const firstLine = text.slice(0, text.search(/[\r\n]|$/));
    records = parseCsv(text, ORDER_IMPORT_MAX_ROWS + 1, preset === "amazon" && firstLine.includes("\t") ? "\t" : ",", rowNumbers);
  } catch (err) {
    if (err instanceof CsvParseFailure && err.code !== "too_large") throw new OrderImportFileFailure(err.code);
    throw err;
  }
  const [header, ...body] = records;
  const columns = resolveColumns(preset, header);
  if (body.length === 0) throw new OrderImportFileFailure("empty");

  const out: OrderImportParse = { preset, totalRows: body.length, orders: [], skipped: [], errors: [], warnings: [] };
  type Group = { ref: string; rows: number[]; shared: Map<Field, string>; lines: ParsedOrderLine[]; seen: Set<string>; shipping: bigint };
  const groups = new Map<string, Group>();

  body.forEach((record, i) => {
    const row = rowNumbers[i + 1];
    if (record.every((c) => c.trim() === "")) return;
    const fail = (field: Field | null, code: string) => out.errors.push({ row, field, code });
    // First: a mistake in a row that is left out anyway must not hold up the file.
    const peek = (field: Field) => (record[columns.get(field) ?? -1] ?? "").slice(0, 120).trim();
    const skip = preset === "generic" ? null : skipReason(peek("status"), peek("fulfilment"));
    if (skip) {
      out.skipped.push({ row, ref: peek("order_ref") || "—", reason: skip });
      return;
    }
    const cells = new Map<Field, string>();
    let broken = false;
    if (record.length > header.length && record.slice(header.length).some((c) => c.trim() !== "")) {
      fail(null, "too_many_cells");
      broken = true;
    }
    for (const [field, at] of columns) {
      const raw = record[at] ?? "";
      if (raw.length > MAX_CELL_CHARS) {
        fail(field, "too_long");
        broken = true;
        continue;
      }
      const value = unwrap(raw, field, preset);
      if (value === "") continue;
      if (CONTROL_CHARS.test(value)) fail(field, "control_characters");
      else if (FORMULA_START.test(value) && !(field === "customer_phone" && PLUS_PHONE.test(value))) fail(field, "formula_injection");
      else if (value.length > (MAX_LENGTH[field] ?? 120)) fail(field, "too_long");
      else if (["order_ref", "line_id", "customer_phone"].includes(field) && /^\d(\.\d+)?e\+?\d+$/i.test(value)) fail(field, "rounded_by_spreadsheet");
      else {
        cells.set(field, value);
        continue;
      }
      broken = true;
    }
    const ref = cells.get("order_ref");
    if (!ref) {
      if (!broken) fail("order_ref", "required");
      return;
    }
    if (!/^[\x20-\x7E]+$/.test(ref)) return fail("order_ref", "invalid_reference");
    const key = ref.toLowerCase();
    const group: Group = groups.get(key) ?? { ref, rows: [], shared: new Map(), lines: [], seen: new Set(), shipping: BigInt(0) };
    groups.set(key, group);
    group.rows.push(row);

    for (const field of SHARED) {
      const value = cells.get(field);
      if (value === undefined) continue;
      const first = group.shared.get(field);
      if (first === undefined) group.shared.set(field, value);
      else if (first.toLowerCase() !== value.toLowerCase()) fail(field, "order_conflict");
    }

    const sku = cells.get("sku");
    if (!sku && !broken) fail("sku", "required");
    const decimal = (field: "quantity" | "unit_price" | "line_total" | "discount" | "shipping_fee" | "shipping_discount"): string | null => {
      const value = cells.get(field);
      if (value === undefined) return null;
      const plain = plainDecimal(value, preset);
      if (plain === null) {
        fail(field, "invalid_decimal");
        broken = true;
      }
      return plain;
    };
    const quantity = decimal("quantity");
    if (cells.get("quantity") === undefined && !broken) fail("quantity", "required");
    if (quantity !== null && parseUnits(quantity) === BigInt(0)) {
      fail("quantity", "not_positive");
      broken = true;
    }
    const unitPrice = decimal("unit_price");
    const lineTotal = unitPrice === null ? decimal("line_total") : null;
    const discount = decimal("discount") ?? "0";
    if (preset !== "generic" && unitPrice === null && lineTotal === null && !broken) {
      fail(columns.has("unit_price") ? "unit_price" : "line_total", "required");
      return;
    }
    const one = parseUnits("1");
    const shipping = parseUnits(decimal("shipping_fee") ?? "0") - parseUnits(decimal("shipping_discount") ?? "0");
    if (shipping > MAX_LINE_AMOUNT * one) {
      fail("shipping_fee", "amount_too_large");
      broken = true;
    }
    if (quantity !== null && parseUnits(quantity) * parseUnits(unitPrice ?? "1") > MAX_LINE_AMOUNT * one * one) {
      fail("quantity", "amount_too_large");
      broken = true;
    } else if (lineTotal !== null && parseUnits(lineTotal) > MAX_LINE_AMOUNT * one) {
      fail("line_total", "amount_too_large");
      broken = true;
    }
    if (broken || !sku || quantity === null) return;
    // Two rows with the same item: a file pasted twice, unless the marketplace gave each its own item number.
    const lineId = cells.get("line_id") ?? null;
    const mark = lineId ? `id:${lineId.toLowerCase()}` : `sku:${sku.toLowerCase()}`;
    if (group.seen.has(mark)) return fail(lineId ? "line_id" : "sku", "duplicate_line");
    group.seen.add(mark);
    group.lines.push({ row, lineId, sku, quantity, unitPrice, lineTotal, discount });
    if (shipping > BigInt(0)) group.shipping += shipping;
  });

  for (const g of groups.values()) {
    const row = g.rows[0];
    const get = (f: Field) => g.shared.get(f) ?? null;
    const fail = (field: Field, code: string) => out.errors.push({ row, field, code });
    const warn = (field: Field, code: string) => out.warnings.push({ row, field, code });
    // The shipping charge becomes a line too.
    if (g.lines.length + (g.shipping > BigInt(0) ? 1 : 0) > ORDER_IMPORT_MAX_LINES) fail("sku", "too_many_lines");

    const date = get("order_date") === null ? null : parseOrderDate(get("order_date")!);
    if (get("order_date") !== null) {
      const day = date && ("orderDate" in date ? date.orderDate : date.placedAt.slice(0, 10));
      if (!day) fail("order_date", "invalid_date");
      // An exact time in UTC can already be tomorrow or still be yesterday here: one day of slack either way.
      else if (Date.parse(day) > Date.parse(today) + ("placedAt" in date! ? 86_400_000 : 0)) fail("order_date", "date_in_future");
      else if (Date.parse(day) < Date.parse(today) - 2 * 365 * 86_400_000) fail("order_date", "date_out_of_range");
    }
    const payment = paymentType(get("payment_type"), get("is_cod"), preset);
    if (payment === null) fail(get("is_cod") !== null ? "is_cod" : "payment_type", "unknown_payment");
    else if (get("payment_type") === null && get("is_cod") === null) warn("payment_type", "payment_assumed_prepaid");
    let phone = get("customer_phone");
    if (phone !== null && !PHONE.test(phone)) {
      // Marketplaces mask or extend numbers ("+91 12345 ext. 67"): the order still counts, the number does not.
      if (preset === "generic") fail("customer_phone", "invalid_phone");
      else warn("customer_phone", "phone_ignored");
      phone = null;
    }
    const currency = get("currency")?.toUpperCase() ?? null;
    if (currency !== null && !/^[A-Z]{3}$/.test(currency)) fail("currency", "invalid_currency");
    const country = get("country")?.toUpperCase() ?? null;
    if (country !== null && !/^[A-Z]{2}$/.test(country)) fail("country", "invalid_country");
    const [line1, overflow] = splitAddress(get("shipping_address") ?? "");
    const rest = [overflow, get("address_2"), get("address_3")].filter(Boolean).join(", ");
    if (rest.length > 200) fail("shipping_address", "too_long");
    if (!line1 || !get("postal_code")) warn(line1 ? "postal_code" : "shipping_address", "address_incomplete");
    out.orders.push({
      ref: g.ref,
      rows: g.rows,
      orderDate: date && "orderDate" in date ? date.orderDate : null,
      placedAt: date && "placedAt" in date ? date.placedAt : null,
      customerName: get("customer_name") ?? get("buyer_name"),
      customerPhone: phone,
      address: { line1: line1 || null, line2: rest || null, city: get("city"), region: get("state"), postalCode: get("postal_code"), countryCode: country },
      paymentType: payment ?? "prepaid",
      currency,
      lines: g.lines,
      shippingFee: g.shipping > BigInt(0) ? formatUnits(g.shipping) : null,
    });
  }
  if (out.orders.length === 0 && out.errors.length === 0 && out.skipped.length === 0) throw new OrderImportFileFailure("empty");
  return out;
}

/**
 * Price and discount of one line in the document currency. A line total that does not divide evenly becomes the next
 * higher unit price and a discount of the difference, so the line still adds up to exactly what the buyer paid.
 */
export function resolveLinePrice(line: ParsedOrderLine, currency: string): { unitPrice: string | null; discount: string } | { error: string } {
  const quantity = parseUnits(line.quantity);
  let discount = parseUnits(line.discount);
  if (!isCurrencyExact(discount, currency)) return { error: "too_many_decimals" };
  if (line.unitPrice !== null || line.lineTotal === null) {
    if (line.unitPrice === null) return { unitPrice: null, discount: formatUnits(discount) };
    const price = parseUnits(line.unitPrice);
    if (!isCurrencyExact(price, currency)) return { error: "too_many_decimals" };
    if (discount > lineGross(quantity, price, currencyMinorUnits(currency))) return { error: "discount_exceeds" };
    return { unitPrice: formatUnits(price), discount: formatUnits(discount) };
  }
  const total = parseUnits(line.lineTotal);
  if (!isCurrencyExact(total, currency)) return { error: "too_many_decimals" };
  if (discount > total) return { error: "discount_exceeds" };
  const factor = BigInt(10) ** BigInt(SCALE);
  const step = currencyUnit(currency);
  const unit = ((total * factor + quantity * step - BigInt(1)) / (quantity * step)) * step;
  discount += lineGross(quantity, unit, currencyMinorUnits(currency)) - total;
  return { unitPrice: formatUnits(unit), discount: formatUnits(discount) };
}

const STATE_NAMES: Record<string, string> = {
  orissa: "21", pondicherry: "34", uttaranchal: "05", "new delhi": "07", "nct of delhi": "07", "delhi ncr": "07", chattisgarh: "22", tamilnadu: "33",
  "dadra and nagar haveli": "26", "daman and diu": "26", "andaman and nicobar": "35", "jammu kashmir": "01",
};
/** Place of supply for the tax engine. `error` when the tax depends on a state we cannot read. */
export function importPlaceOfSupply(regime: TaxRegime, sellerCountry: string, address: { region: string | null; countryCode: string | null }): { code: string | null; error?: true; missing?: true } {
  if ((address.countryCode ?? sellerCountry) !== sellerCountry) return { code: null };
  if (regime === "IN_GST") {
    if (!address.region) return { code: null, missing: true };
    const name = address.region.toLowerCase().replace(/&/g, " and ").replace(/\s+/g, " ").trim();
    const code = gstStateCode(name) ?? STATE_NAMES[name] ?? null;
    return code ? { code } : { code: null, error: true };
  }
  if (regime === "US_SALES_TAX" || regime === "CA_SALES_TAX") {
    if (!address.region) return { code: null, missing: true };
    const code = address.region.trim().toUpperCase();
    return /^[A-Z]{2}$/.test(code) ? { code } : { code: null, error: true };
  }
  return { code: null };
}

// ---------------------------------------------------------------------------
// Against the catalog, the stock and the orders that exist
// ---------------------------------------------------------------------------
export type ImportProduct = {
  id: string;
  sku: string;
  deleted: boolean;
  isBundle: boolean;
  /** Boxes, tape: bought and used up, never sold. */
  isAssociated: boolean;
  trackInventory: boolean;
  /** Combo parts that hold stock. */
  components: readonly { productId: string; quantity: string }[];
};
export type ImportStock = { sellable: string; expired: string };
export type ImportShortage = { row: number; sku: string; productId: string; needed: string; left: string; code: "insufficient_stock" | "insufficient_unexpired_stock" | "expired_stock_only" };
export type OrderImportEvaluation = {
  /** Row -> product of its SKU. */
  products: Map<number, ImportProduct>;
  errors: OrderImportIssue[];
  warnings: OrderImportIssue[];
  shortages: ImportShortage[];
};

const ZERO = BigInt(0);

/** SKUs are case-sensitive in the catalog. A file may differ in case as long as only one live SKU can be meant. */
export function skuFinder(products: readonly ImportProduct[]): (sku: string) => ImportProduct | "sku_deleted" | "sku_ambiguous" | "unknown_sku" {
  const live = products.filter((p) => !p.deleted);
  const exact = new Map(live.map((p) => [p.sku, p]));
  return (sku) => {
    const hit = exact.get(sku);
    if (hit) return hit;
    const loose = live.filter((p) => p.sku.toLowerCase() === sku.toLowerCase());
    if (loose.length === 1) return loose[0];
    if (loose.length > 1) return "sku_ambiguous";
    return products.some((p) => p.sku.toLowerCase() === sku.toLowerCase()) ? "sku_deleted" : "unknown_sku";
  };
}

/**
 * Orders take stock in the order of the file, so the first order that no longer fits is the one reported. Orders that stay
 * pending hold no stock: a shortage is only a warning then.
 */
export function evaluateOrderImport(input: {
  orders: readonly ParsedOrder[];
  products: readonly ImportProduct[];
  /** Product id -> stock at the chosen location. */
  stock: ReadonlyMap<string, ImportStock>;
  /** Lower-case numbers of orders that already exist for the store or channel. */
  existingRefs: ReadonlySet<string>;
  confirm: boolean;
}): OrderImportEvaluation {
  const out: OrderImportEvaluation = { products: new Map(), errors: [], warnings: [], shortages: [] };
  const find = skuFinder(input.products);
  const left = new Map([...input.stock].map(([id, s]) => [id, { sellable: parseUnits(s.sellable), expired: parseUnits(s.expired) }]));
  for (const order of input.orders) {
    if (input.existingRefs.has(order.ref.toLowerCase())) out.errors.push({ row: order.rows[0], field: "order_ref", code: "duplicate_order" });
    const need = new Map<string, { units: bigint; row: number; sku: string }>();
    for (const line of order.lines) {
      const product = find(line.sku);
      if (typeof product === "string") {
        out.errors.push({ row: line.row, field: "sku", code: product });
        continue;
      }
      if (product.isAssociated) {
        out.errors.push({ row: line.row, field: "sku", code: "associated_item" });
        continue;
      }
      if (product.isBundle && product.components.length === 0) {
        out.errors.push({ row: line.row, field: "sku", code: "bundle_empty" });
        continue;
      }
      out.products.set(line.row, product);
      const parts = product.isBundle ? product.components : product.trackInventory ? [{ productId: product.id, quantity: "1" }] : [];
      for (const part of parts) {
        const units = lineGross(parseUnits(line.quantity), parseUnits(part.quantity), SCALE);
        const before = need.get(part.productId);
        need.set(part.productId, { units: (before?.units ?? ZERO) + units, row: line.row, sku: line.sku });
      }
    }
    const short: ImportShortage[] = [];
    for (const [productId, n] of need) {
      const have = left.get(productId) ?? { sellable: ZERO, expired: ZERO };
      if (n.units <= have.sellable) continue;
      const code = have.expired === ZERO || have.sellable + have.expired < n.units ? "insufficient_stock" : have.sellable <= ZERO ? "expired_stock_only" : "insufficient_unexpired_stock";
      short.push({ row: n.row, sku: n.sku, productId, needed: formatUnits(n.units), left: formatUnits(have.sellable > ZERO ? have.sellable : ZERO), code });
    }
    for (const s of short) (input.confirm ? out.errors : out.warnings).push({ row: s.row, field: "quantity", code: s.code });
    out.shortages.push(...short);
    if (short.length === 0) for (const [productId, n] of need) left.get(productId)!.sellable -= n.units;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sample files
// ---------------------------------------------------------------------------
export const ORDER_IMPORT_SAMPLE_HEADERS: Record<OrderImportPreset, readonly string[]> = {
  generic: GENERIC_ORDER_HEADERS,
  flipkart: [
    "Order Id", "Order Item Id", "Order Date", "Order State", "SKU", "Quantity", "Selling Price Per Item", "Payment Mode", "Buyer Name", "Phone No",
    "Address Line 1", "City", "State", "PIN Code",
  ],
  amazon: [
    "order-id", "order-item-id", "purchase-date", "buyer-name", "recipient-name", "sku", "quantity-purchased", "currency", "item-price", "is-cod",
    "ship-address-1", "ship-city", "ship-state", "ship-postal-code", "ship-country",
  ],
};

/** One order with one item and one with two, in example data. `day` is the workspace's date. */
export function sampleOrderImportRows(preset: OrderImportPreset, day: string, currency = "INR"): string[][] {
  if (preset === "flipkart") {
    return [
      ["OD100000000000000001", "11000000000000001", day, "Approved", "TSHIRT-BLK-M", "1", "499.00", "Prepaid", "Asha Rao", "9800000001", "12 MG Road", "Bengaluru", "Karnataka", "560001"],
      ["OD100000000000000002", "11000000000000002", day, "Approved", "TSHIRT-BLK-M", "2", "499.00", "COD", "Vikram Shah", "9800000002", "4 Marine Drive", "Mumbai", "Maharashtra", "400002"],
      ["OD100000000000000002", "11000000000000003", day, "Approved", "MUG-WHT", "1", "249.00", "COD", "Vikram Shah", "9800000002", "4 Marine Drive", "Mumbai", "Maharashtra", "400002"],
    ];
  }
  if (preset === "amazon") {
    const at = `${day}T00:00:00+00:00`;
    return [
      ["400-0000001-0000001", "50000000000001", at, "Asha Rao", "Asha Rao", "TSHIRT-BLK-M", "1", currency, "499.00", "false", "12 MG Road", "Bengaluru", "Karnataka", "560001", "IN"],
      ["400-0000001-0000002", "50000000000002", at, "Vikram Shah", "Vikram Shah", "TSHIRT-BLK-M", "2", currency, "998.00", "true", "4 Marine Drive", "Mumbai", "Maharashtra", "400002", "IN"],
      ["400-0000001-0000002", "50000000000003", at, "Vikram Shah", "Vikram Shah", "MUG-WHT", "1", currency, "249.00", "true", "4 Marine Drive", "Mumbai", "Maharashtra", "400002", "IN"],
    ];
  }
  return [
    ["WEB-1001", day, "Asha Rao", "9800000001", "12 MG Road", "Bengaluru", "Karnataka", "560001", "prepaid", "TSHIRT-BLK-M", "1", "499.00", "0"],
    ["WEB-1002", day, "Vikram Shah", "9800000002", "4 Marine Drive", "Mumbai", "Maharashtra", "400002", "cod", "TSHIRT-BLK-M", "2", "499.00", "50.00"],
    // More items of one order: repeat the order number, leave the rest empty.
    ["WEB-1002", "", "", "", "", "", "", "", "", "MUG-WHT", "1", "249.00", "0"],
  ];
}
