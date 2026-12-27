/**
 * Bulk catalog + stock-in CSV import: parsing, per-row validation and DTOs. Pure and client-safe,
 * so the same rules run in unit tests, in the Part 2 preview UI and in the server actions.
 *
 * Row semantics (decided in SQL by app.rpc_catalog_import, which knows the tenant catalog):
 *   - unknown SKU  -> create the product (name + selling_price required), optional opening stock
 *   - live SKU     -> stock-in only; product metadata columns are ignored (never overwritten)
 *   - bundle / non-tracked / soft-deleted SKU, unknown warehouse -> row error
 *   - bundle_items ("SKU_A:1|SKU_B:2") on an unknown SKU -> create a virtual bundle (no stock_qty);
 *     on an existing bundle -> replace its recipe; on an existing simple SKU -> bundle_type_change
 * Components resolve case-insensitively against live SKUs or simple SKUs created in the same file
 * (SQL applies simple rows first, then bundles, in one transaction).
 *   - batch_number + expiry_date (YYYY-MM-DD): required for stock of a SKU with expiry tracking; a new
 *     SKU whose first row has a batch is created with expiry tracking on. One row per batch.
 *   - type: selling | associated | service | product. Blank = the type an existing SKU has; for a new SKU
 *     product when bundle_items is filled, else selling. The type of an existing SKU is never changed here.
 *   - cost_price is what the item costs to buy (extra costs are added in the app, not in the file).
 * This module only checks shape: formula injection, decimals, formats, caps, duplicate pairs.
 */
import { z } from "zod";

import { BUNDLE_MAX_COMPONENT_QTY, BUNDLE_MAX_COMPONENTS } from "./bundle-limits.ts";
import { CATEGORY_MAX_LENGTH, normalizeCategory } from "./category.ts";
import { calendarDaySchema, type ItemKind } from "./schemas.ts";

export { BUNDLE_MAX_COMPONENT_QTY, BUNDLE_MAX_COMPONENTS };

export const CATALOG_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const CATALOG_IMPORT_MAX_ROWS = 500;

export const CATALOG_IMPORT_HEADERS = [
  "sku",
  "name",
  "category",
  "barcode",
  "unit_of_measure",
  "cost_price",
  "mrp",
  "selling_price",
  "tax_code",
  "weight_kg",
  "warehouse_code",
  "stock_qty",
  "reason",
  "bundle_items",
  "batch_number",
  "expiry_date",
  "mfg_date",
  // Last, so a file filled in by column position still fits.
  "type",
] as const;
export type CatalogImportHeader = (typeof CATALOG_IMPORT_HEADERS)[number];

export const CATALOG_ROW_TYPES = ["selling", "associated", "service", "product"] as const;
export type CatalogRowType = (typeof CATALOG_ROW_TYPES)[number];

/** The `type` cell of an export: the same words the import reads. */
export function catalogRowType(isBundle: boolean, itemKind: ItemKind): CatalogRowType {
  if (isBundle) return "product";
  return itemKind === "goods" ? "selling" : itemKind;
}

/** Columns that describe the product; ignored (warning) on rows for an existing SKU. */
export const CATALOG_IMPORT_METADATA_COLUMNS = [
  "name",
  "category",
  "barcode",
  "unit_of_measure",
  "cost_price",
  "mrp",
  "selling_price",
  "tax_code",
  "weight_kg",
] as const satisfies readonly CatalogImportHeader[];

/** Recipe limits (same as app.tg_bundle_items_validate). */

/** Batch idempotency key. Shorter than the stock key limit so `<key>:r<row>` still fits (120). */
export const catalogImportKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$/);

// ---------------------------------------------------------------------------
// RFC 4180 parser
// ---------------------------------------------------------------------------
export type CsvParseError = "empty" | "unterminated_quote" | "too_many_rows" | "too_large" | "binary";

export class CsvParseFailure extends Error {
  readonly code: CsvParseError;
  constructor(code: CsvParseError) {
    super(`CSV parse failed: ${code}`);
    this.code = code;
    this.name = "CsvParseFailure";
  }
}

/**
 * Parse CSV text into records. Handles a UTF-8 BOM, quoted fields with embedded commas / quotes /
 * newlines, CRLF or LF records. Fully blank lines are skipped. `maxRecords` bounds work on hostile
 * input (header + data rows). `rowNumbers` receives the spreadsheet row of each record, blank lines counted.
 */
export function parseCsv(text: string, maxRecords = CATALOG_IMPORT_MAX_ROWS + 1, delimiter: "," | "\t" = ",", rowNumbers?: number[]): string[][] {
  if (text.includes("\u0000")) throw new CsvParseFailure("binary");
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;

  let row = 0;

  const endRecord = () => {
    row += 1;
    record.push(field);
    const blank = record.length === 1 && record[0].trim() === "";
    if (!blank) {
      if (records.length >= maxRecords) throw new CsvParseFailure("too_many_rows");
      records.push(record);
      rowNumbers?.push(row);
    }
    record = [];
    field = "";
    fieldStarted = false;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      record.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\r") {
      if (src[i + 1] === "\n") i += 1;
      endRecord();
    } else if (ch === "\n") {
      endRecord();
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes) throw new CsvParseFailure("unterminated_quote");
  if (field !== "" || record.length > 0) endRecord();
  if (records.length === 0) throw new CsvParseFailure("empty");
  return records;
}

// ---------------------------------------------------------------------------
// Row validation
// ---------------------------------------------------------------------------
/** Spreadsheet formula starts (also after leading whitespace) and control-character starts. */
export const FORMULA_START = /^(?:\s*[=+\-@]|[\t\r\n])/;
export const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const blankToNull = (v: unknown) => (typeof v === "string" && v.trim() === "" ? null : v);

const safeText = (max: number) =>
  z
    .string()
    .refine((v) => !FORMULA_START.test(v), "formula_injection")
    .refine((v) => !CONTROL_CHARS.test(v), "control_characters")
    .transform((v) => v.trim())
    .pipe(z.string().max(max, "too_long"));

const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blankToNull, schema.nullable());

const decimal = (pattern: RegExp) =>
  z
    .string()
    .transform((v) => v.trim())
    .pipe(z.string().regex(pattern, "invalid_decimal"));

const MONEY = /^\d{1,10}(\.\d{1,4})?$/;
const WEIGHT = /^\d{1,6}(\.\d{1,4})?$/;
const QTY = /^-?\d{1,10}(\.\d{1,4})?$/;

export type BundleItemInput = { sku: string; quantity: number };

const dayCellSchema = z
  .string()
  .transform((v) => v.trim())
  .pipe(calendarDaySchema);

const BUNDLE_PAIR = /^([A-Za-z0-9][A-Za-z0-9._/-]{0,63})\s*:\s*(\d{1,4})$/;

/**
 * "SKU_A:1|SKU_B:2" -> [{sku, quantity}]. Whole quantities 1..9999, at most 50 pairs, no SKU twice
 * (case-insensitive). Returns an error code instead of throwing.
 */
export function parseBundleItems(raw: string): { ok: true; items: BundleItemInput[] } | { ok: false; code: string } {
  const pairs = raw.split("|").map((p) => p.trim());
  if (pairs.length > BUNDLE_MAX_COMPONENTS) return { ok: false, code: "bundle_items_too_many" };
  const items: BundleItemInput[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    const m = BUNDLE_PAIR.exec(pair);
    if (!m) return { ok: false, code: "invalid_bundle_items" };
    const quantity = Number(m[2]);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > BUNDLE_MAX_COMPONENT_QTY) {
      return { ok: false, code: "bundle_items_quantity" };
    }
    const key = m[1].toLowerCase();
    if (seen.has(key)) return { ok: false, code: "bundle_items_duplicate" };
    seen.add(key);
    items.push({ sku: m[1], quantity });
  }
  return { ok: true, items };
}

const bundleItemsCellSchema = z
  .string()
  .refine((v) => !FORMULA_START.test(v), "formula_injection")
  .refine((v) => !CONTROL_CHARS.test(v), "control_characters")
  .transform((v, ctx) => {
    const parsed = parseBundleItems(v.trim());
    if (!parsed.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.code });
      return z.NEVER;
    }
    return parsed.items;
  });

const stockQtySchema = decimal(QTY)
  .refine((v) => !v.startsWith("-"), "stock_qty_negative")
  .refine((v) => !/^0+(\.0+)?$/.test(v), "stock_qty_not_positive");

export const catalogImportRowSchema = z
  .object({
    sku: z
      .string()
      .refine((v) => !FORMULA_START.test(v), "formula_injection")
      .transform((v) => v.trim())
      .pipe(z.string().min(1, "required").regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/, "invalid_sku")),
    name: optional(safeText(200)),
    type: optional(
      z
        .string()
        .transform((v) => v.trim().toLowerCase())
        .pipe(z.enum(CATALOG_ROW_TYPES, "invalid_type"))
    ),
    category: optional(safeText(CATEGORY_MAX_LENGTH).transform((v) => normalizeCategory(v))),
    barcode: optional(
      z
        .string()
        .refine((v) => !FORMULA_START.test(v), "formula_injection")
        .transform((v) => v.trim())
        .pipe(z.string().regex(/^[\x20-\x7E]{1,128}$/, "invalid_barcode"))
    ),
    unit_of_measure: optional(
      z
        .string()
        .transform((v) => v.trim().toLowerCase())
        .pipe(z.string().regex(/^[a-z]{1,10}$/, "invalid_uom"))
    ),
    cost_price: optional(decimal(MONEY)),
    mrp: optional(decimal(MONEY)),
    selling_price: optional(decimal(MONEY)),
    tax_code: optional(
      z
        .string()
        .transform((v) => v.trim())
        .pipe(z.string().regex(/^[A-Za-z0-9._ -]{1,40}$/, "invalid_tax_code"))
    ),
    weight_kg: optional(decimal(WEIGHT)),
    warehouse_code: optional(
      z
        .string()
        .transform((v) => v.trim().toUpperCase())
        .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/, "invalid_warehouse_code"))
    ),
    stock_qty: optional(stockQtySchema),
    reason: optional(safeText(200)),
    bundle_items: optional(bundleItemsCellSchema),
    batch_number: optional(safeText(60)),
    expiry_date: optional(dayCellSchema),
    mfg_date: optional(dayCellSchema),
  })
  .superRefine((row, ctx) => {
    const issue = (field: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    if (row.batch_number || row.expiry_date || row.mfg_date) {
      if (!row.batch_number) issue("batch_number", "batch_incomplete");
      else if (!row.expiry_date) issue("expiry_date", "batch_incomplete");
      else if (row.mfg_date && row.mfg_date > row.expiry_date) issue("mfg_date", "mfg_after_expiry");
    }
  })
  .superRefine((row, ctx) => {
    // Runs even when a field failed (zod keeps the raw value), so only act on a parsed recipe.
    if (!Array.isArray(row.bundle_items) || typeof row.sku !== "string") return;
    // A bundle is virtual: its stock is derived from the components.
    if (row.stock_qty !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stock_qty"], message: "bundle_not_stockable" });
    }
    if (row.bundle_items.some((c) => c.sku.toLowerCase() === row.sku.toLowerCase())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bundle_items"], message: "bundle_items_self" });
    }
  });

export type CatalogImportRow = z.infer<typeof catalogImportRowSchema> & { row: number };

export type CatalogImportParseResult = {
  rows: CatalogImportRow[];
  /** Rows that failed shape validation (action "error"); never sent to the database. */
  invalid: CatalogImportRowResult[];
  /** Data rows read from the file (valid + invalid). */
  totalRows: number;
};

export type CatalogImportFileError =
  | CsvParseError
  | "missing_sku_column"
  | "unknown_column"
  | "duplicate_column"
  | "no_data_rows";

export class CatalogImportFileFailure extends Error {
  readonly code: CatalogImportFileError;
  readonly column: string | null;
  constructor(code: CatalogImportFileError, column: string | null = null) {
    super(`CSV import rejected: ${code}`);
    this.code = code;
    this.column = column;
    this.name = "CatalogImportFileFailure";
  }
}

function headerKey(raw: string): string {
  return raw.replace(/^\uFEFF/, "").trim().toLowerCase();
}

/**
 * Validate CSV text into normalized rows + row-level issues. Throws CatalogImportFileFailure for
 * problems with the file as a whole (size, header, structure). Row numbers are 1-based data rows
 * (the header is row 0), matching what a spreadsheet shows minus the header line.
 */
export function parseCatalogImport(text: string): CatalogImportParseResult {
  if (new TextEncoder().encode(text).byteLength > CATALOG_IMPORT_MAX_BYTES) {
    throw new CatalogImportFileFailure("too_large");
  }
  let records: string[][];
  try {
    records = parseCsv(text);
  } catch (err) {
    if (err instanceof CsvParseFailure) throw new CatalogImportFileFailure(err.code);
    throw err;
  }
  const header = records[0].map(headerKey);
  const known = new Set<string>(CATALOG_IMPORT_HEADERS);
  const seen = new Set<string>();
  for (const h of header) {
    if (!known.has(h)) throw new CatalogImportFileFailure("unknown_column", h.slice(0, 40));
    if (seen.has(h)) throw new CatalogImportFileFailure("duplicate_column", h);
    seen.add(h);
  }
  if (!seen.has("sku")) throw new CatalogImportFileFailure("missing_sku_column");

  const data = records.slice(1);
  if (data.length === 0) throw new CatalogImportFileFailure("no_data_rows");

  const rows: CatalogImportRow[] = [];
  const invalid: CatalogImportRowResult[] = [];
  const pairs = new Set<string>();
  const skuIndex = header.indexOf("sku");

  data.forEach((cells, index) => {
    const rowNo = index + 1;
    const reject = (errors: { field: string; code: string }[]) =>
      invalid.push({
        row: rowNo,
        // Display only (already length-capped); the cell is never written anywhere.
        sku: (cells[skuIndex] ?? "").trim().slice(0, 64),
        action: "error",
        warehouseCode: null,
        stockQty: null,
        batchNumber: null,
        expiryDate: null,
        productId: null,
        isBundle: (cells[header.indexOf("bundle_items")] ?? "").trim() !== "",
        bundleItems: null,
        errors,
        warnings: [],
      });
    if (cells.length > header.length && cells.slice(header.length).some((c) => c.trim() !== "")) {
      reject([{ field: "row", code: "too_many_cells" }]);
      return;
    }
    const raw: Record<string, string> = {};
    for (const h of CATALOG_IMPORT_HEADERS) raw[h] = "";
    header.forEach((h, i) => {
      raw[h] = cells[i] ?? "";
    });
    const parsed = catalogImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      reject(parsed.error.issues.map((issue) => ({ field: String(issue.path[0] ?? "row"), code: issue.message })));
      return;
    }
    // Same SKU twice for the same warehouse (and batch) cell: ambiguous (sum? overwrite?) -> reject the repeat.
    // Blank vs explicit default-warehouse codes are caught again in SQL after resolution.
    const pairKey = `${parsed.data.sku}\u0000${parsed.data.warehouse_code ?? ""}\u0000${parsed.data.batch_number?.toLowerCase() ?? ""}\u0000${parsed.data.expiry_date ?? ""}`;
    if (pairs.has(pairKey)) {
      reject([{ field: "sku", code: "duplicate_row" }]);
      return;
    }
    pairs.add(pairKey);
    rows.push({ ...parsed.data, row: rowNo });
  });

  return { rows, invalid, totalRows: data.length };
}

// ---------------------------------------------------------------------------
// Results (returned by preview / commit actions; produced by app.rpc_catalog_import)
// ---------------------------------------------------------------------------
export type CatalogImportRowAction = "create" | "stock_in" | "bundle_update" | "noop" | "error";

export type CatalogImportRowErrorCode =
  | "name_required"
  | "selling_price_required"
  | "unknown_warehouse"
  | "no_warehouse"
  | "not_stockable"
  | "sku_deleted"
  | "duplicate_row"
  | "barcode_taken"
  | "duplicate_barcode"
  | "quota_exceeded"
  | "bundle_not_stockable"
  | "bundle_type_change"
  | "type_change"
  | "type_has_no_components"
  | "bundle_items_required"
  | "selling_item_required"
  | "component_is_service"
  | "service_not_stockable"
  | "component_self"
  | "component_duplicate"
  | "component_ambiguous"
  | "component_is_bundle"
  | "component_not_stockable"
  | "component_deleted"
  | "component_not_found"
  | "batch_incomplete"
  | "batch_needs_stock"
  | "batch_required"
  | "expiry_not_tracked"
  | "mfg_after_expiry"
  | "mfg_date_mismatch"
  /** Added by the import action (not SQL): a new SKU names a tax code without a rate. */
  | "unknown_tax_code";

/** Shape-level bundle_items codes from parseCatalogImport (never sent to SQL). */
export type CatalogImportBundleShapeCode =
  | "invalid_bundle_items"
  | "bundle_items_too_many"
  | "bundle_items_quantity"
  | "bundle_items_duplicate"
  | "bundle_items_self";

export type CatalogImportRowWarningCode = "metadata_ignored" | "no_stock_qty" | "bundle_unchanged" | "bundle_cost_calculated";

/** A resolved recipe line; productId is null in a preview for a SKU created by the same file. */
export type CatalogImportBundleItem = { sku: string; productId: string | null; quantity: number };

export type CatalogImportRowResult = {
  row: number;
  sku: string;
  action: CatalogImportRowAction;
  warehouseCode: string | null;
  stockQty: string | null;
  batchNumber: string | null;
  expiryDate: string | null;
  productId: string | null;
  /** Row creates / updates a virtual bundle (or names an existing one). */
  isBundle: boolean;
  /** Resolved recipe for bundle rows without errors; null otherwise. */
  bundleItems: CatalogImportBundleItem[] | null;
  /** Validation (shape) issues from parseCatalogImport, or a catalog rule from SQL. `sku` names the component. */
  errors: { field: string; code: string; sku?: string }[];
  warnings: CatalogImportRowWarningCode[];
};

export type CatalogImportSummary = {
  totalRows: number;
  create: number;
  stockIn: number;
  noop: number;
  errors: number;
  /** Sum of stock_qty that is (or would be) posted, NUMERIC(14,4) text. */
  unitsIn: string;
  /** Bundles created (included in `create`) and existing recipes replaced. */
  bundleCreate: number;
  bundleUpdate: number;
};

export type CatalogImportResult = {
  status: "preview" | "committed" | "replayed" | "rejected";
  batchId: string | null;
  summary: CatalogImportSummary;
  rows: CatalogImportRowResult[];
};

export type CatalogImportRpcRow = Record<string, string | number | null | BundleItemInput[]>;

/** Payload sent to app.rpc_catalog_import (snake_case = SQL jsonb keys). */
export function toRpcRows(rows: CatalogImportRow[]): CatalogImportRpcRow[] {
  return rows.map((r) => ({
    row: r.row,
    sku: r.sku,
    name: r.name,
    type: r.type,
    category: r.category,
    barcode: r.barcode,
    uom: r.unit_of_measure,
    cost_price: r.cost_price,
    mrp: r.mrp,
    selling_price: r.selling_price,
    tax_code: r.tax_code,
    weight_kg: r.weight_kg,
    warehouse_code: r.warehouse_code,
    stock_qty: r.stock_qty,
    reason: r.reason,
    bundle_items: r.bundle_items,
    batch_number: r.batch_number,
    expiry_date: r.expiry_date,
    mfg_date: r.mfg_date,
  }));
}

// ---------------------------------------------------------------------------
// Sample CSV
// ---------------------------------------------------------------------------
/**
 * Template rows: a new SKU with opening stock, a new SKU without stock, a stock-in for an
 * existing SKU (only sku / warehouse_code / stock_qty / reason filled), an associated item, a service and a
 * Product built from two new SKUs and the associated item of the same file. Currency-neutral prices; tax_code is left blank because codes
 * come from the tenant's own tax profile.
 */
export function sampleCatalogImportRows(warehouseCode: string): Record<CatalogImportHeader, string>[] {
  const blank = Object.fromEntries(CATALOG_IMPORT_HEADERS.map((h) => [h, ""])) as Record<CatalogImportHeader, string>;
  return [
    {
      sku: "TSHIRT-BLK-M",
      name: "Cotton T-Shirt Black (M)",
      type: "selling",
      category: "Men's Wear",
      barcode: "",
      unit_of_measure: "ea",
      cost_price: "180.00",
      mrp: "599.00",
      selling_price: "499.00",
      tax_code: "",
      weight_kg: "0.2",
      warehouse_code: warehouseCode,
      stock_qty: "25",
      reason: "Opening stock",
      bundle_items: "",
      batch_number: "",
      expiry_date: "",
      mfg_date: "",
    },
    {
      sku: "MUG-CER-350",
      name: "Ceramic Mug 350ml",
      type: "selling",
      category: "Home & Kitchen",
      barcode: "",
      unit_of_measure: "ea",
      cost_price: "95.50",
      mrp: "",
      selling_price: "249.00",
      tax_code: "",
      weight_kg: "0.35",
      warehouse_code: "",
      stock_qty: "",
      reason: "",
      bundle_items: "",
      batch_number: "",
      expiry_date: "",
      mfg_date: "",
    },
    {
      sku: "EXISTING-SKU-001",
      name: "",
      type: "",
      category: "",
      barcode: "",
      unit_of_measure: "",
      cost_price: "",
      mrp: "",
      selling_price: "",
      tax_code: "",
      weight_kg: "",
      warehouse_code: warehouseCode,
      stock_qty: "40",
      reason: "Supplier delivery",
      bundle_items: "",
      batch_number: "",
      expiry_date: "",
      mfg_date: "",
    },
    {
      ...blank,
      sku: "GIFT-BOX-S",
      name: "Gift Box Small",
      type: "associated",
      category: "Packaging",
      unit_of_measure: "ea",
      cost_price: "12.00",
      warehouse_code: warehouseCode,
      stock_qty: "50",
      reason: "Opening stock",
    },
    {
      ...blank,
      sku: "SVC-GIFT-WRAP",
      name: "Gift Wrapping",
      type: "service",
      category: "Services",
      unit_of_measure: "ea",
      selling_price: "49.00",
    },
    {
      sku: "COMBO-TEE-MUG",
      name: "T-Shirt + Mug Combo",
      type: "product",
      category: "Gift Sets",
      barcode: "",
      unit_of_measure: "ea",
      cost_price: "",
      mrp: "",
      selling_price: "699.00",
      tax_code: "",
      weight_kg: "0.55",
      warehouse_code: "",
      stock_qty: "",
      reason: "",
      bundle_items: "TSHIRT-BLK-M:1|MUG-CER-350:1|GIFT-BOX-S:1",
      batch_number: "",
      expiry_date: "",
      mfg_date: "",
    },
  ];
}
