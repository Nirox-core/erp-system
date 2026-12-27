/**
 * Accounting exports (pure, node-testable): GSTR-1 (B2B / B2CL / B2CS / CDNR / CDNUR / table 8 nil-rated,
 * exempt and non-GST / table 12 HSN for B2B and B2C / table 13 documents issued) and a sales register in generic, Tally, Zoho Books, Xero and QuickBooks column layouts.
 *
 * Formula-injection safe: every text cell goes through csvCell; numeric cells must match a strict
 * NUMERIC pattern. Money sums use BigInt (scale 4), never JS floats. GSTR-1 sections only include
 * IN_GST documents and are in INR: foreign-currency documents use the exchange rate locked on them,
 * carried exactly and rounded once per cell. KNOWN BOUNDARY: column layouts follow each tool's published import template;
 * re-verify against the current template before a tenant's first import.
 */
import { csvCell } from "../audit/csv.ts";
import { divRound, formatUnits, parseUnits, sumUnits } from "../money/decimal.ts";
import type { ExportKind } from "./kinds.ts";

export type TaxCategory = "taxable" | "nil_rated" | "exempt" | "non_gst";

export type ExportLine = {
  description: string;
  sku: string | null;
  hsnSac: string | null;
  uom: string | null;
  quantity: string;
  unitPrice: string;
  discount: string;
  taxableValue: string;
  taxRate: string;
  taxAmount: string;
  lineTotal: string;
  /** IN_GST documents (app.gst_tax_category); null elsewhere. */
  taxCategory: TaxCategory | null;
  components: { code: string; rate: string; amount: string }[];
};

export type ExportDocument = {
  docType: "invoice" | "credit_note";
  number: string;
  invoiceType: string;
  date: string;
  dueDate: string | null;
  status: string;
  source: string;
  channel: string | null;
  buyerName: string | null;
  buyerTaxId: string | null;
  placeOfSupply: string | null;
  supplyType: string | null;
  reverseCharge: boolean;
  taxRegime: string | null;
  currency: string;
  /** Currency that `exchangeRate` converts to (1 currency = rate baseCurrency). */
  baseCurrency: string | null;
  exchangeRate: string | null;
  subtotal: string;
  taxTotal: string;
  grandTotal: string;
  baseGrandTotal: string | null;
  againstNumber: string | null;
  /** Credit notes: grand total of the invoice they credit (same currency), which decides B2CL. */
  againstTotal: string | null;
  lines: ExportLine[];
};

/** GSTR-1 table 13: one ERP number series in the period (never marketplace numbers). */
export type IssuedSeries = {
  nature: "invoice" | "credit_note" | "delivery_challan";
  prefix: string;
  fromNumber: string;
  toNumber: string;
  total: number;
  cancelled: number;
};

export type AccountingFormat = "generic" | "tally" | "zoho_books" | "xero" | "quickbooks";

/** GSTR-1 is filed in INR; a document that cannot be converted stops the export instead of being misstated. */
export class GstCurrencyError extends Error {
  readonly documentNumber: string;

  constructor(documentNumber: string) {
    super(`no locked INR exchange rate on ${documentNumber}`);
    this.documentNumber = documentNumber;
    this.name = "GstCurrencyError";
  }
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

function n(value: string | bigint): string {
  const s = typeof value === "bigint" ? formatUnits(value) : value;
  if (!NUMERIC.test(s)) throw new Error(`non-numeric export value: ${s}`);
  return s;
}

/** Money at 2 dp for filing / accounting tools (values are already currency-exact). */
function m2(value: string | bigint): string {
  const units = typeof value === "bigint" ? value : parseUnits(value);
  return n(formatUnits(units, units % BigInt(100) === BigInt(0) ? 2 : 3));
}

const t = (value: string | null | undefined): string => csvCell(value ?? "");

function toCsv(header: string[], rows: string[][]): string {
  return [header.map(t).join(","), ...rows.map((r) => r.join(","))].join("\r\n") + "\r\n";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** YYYY-MM-DD -> dd-MMM-yyyy (GST offline tool format). */
export function gstDate(iso: string): string {
  const [y, mo, d] = iso.slice(0, 10).split("-");
  return `${d}-${MONTHS[Number(mo) - 1] ?? "Jan"}-${y}`;
}

function dmy(iso: string, sep = "-"): string {
  const [y, mo, d] = iso.slice(0, 10).split("-");
  return `${d}${sep}${mo}${sep}${y}`;
}

/** GST state codes (place of supply) -> "27-Maharashtra" as the GST portal expects. */
export const GST_STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka",
  "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "96": "Foreign Country",
  "97": "Other Territory",
};

export function gstPlaceOfSupply(code: string | null): string {
  if (!code) return "";
  const c = code.trim().padStart(2, "0");
  return GST_STATES[c] ? `${c}-${GST_STATES[c]}` : c;
}

const GSTIN = /^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$/;

export const isGstin = (value: string | null | undefined): boolean => !!value && GSTIN.test(value.trim().toUpperCase());

export const UQC: Record<string, string> = {
  ea: "NOS-NUMBERS",
  nos: "NOS-NUMBERS",
  pcs: "PCS-PIECES",
  kg: "KGS-KILOGRAMS",
  g: "GMS-GRAMMES",
  l: "LTR-LITRES",
  ml: "MLT-MILILITRE",
  m: "MTR-METERS",
  box: "BOX-BOX",
  set: "SET-SETS",
  pair: "PRS-PAIRS",
  doz: "DOZ-DOZENS",
};

/**
 * INR amounts are kept at 14 decimals (4 for the amount, 10 for exchange_rate NUMERIC(20,10)), so a
 * conversion is an exact product; `inr2` rounds once, when the cell is written.
 */
const RATE_DECIMALS = 10;
const RATE_ONE = BigInt(10) ** BigInt(RATE_DECIMALS);
const RATE = /^(\d{1,10})(?:\.(\d{1,10}))?$/;

/** Locked document -> INR rate, scaled by 10^10. */
function inrRate(d: ExportDocument): bigint {
  if (d.currency === "INR") return RATE_ONE;
  const m = d.baseCurrency === "INR" ? RATE.exec(d.exchangeRate?.trim() ?? "") : null;
  const rate = m ? BigInt(m[1]) * RATE_ONE + BigInt((m[2] ?? "").padEnd(RATE_DECIMALS, "0")) : BigInt(0);
  if (rate === BigInt(0)) throw new GstCurrencyError(d.number);
  return rate;
}

function inr2(value: bigint): string {
  const paise = divRound(value, RATE_ONE * BigInt(100));
  return n(formatUnits(paise * BigInt(100), 2));
}

type GstDocument = ExportDocument & { rate: bigint };

/** Tax invoices (issued / paid) or credit notes that count for GSTR-1; void, proforma and challan never do. */
function gstDocuments(docs: readonly ExportDocument[], docType: ExportDocument["docType"]): GstDocument[] {
  return docs
    .filter(
      (d) =>
        d.docType === docType &&
        d.taxRegime === "IN_GST" &&
        (docType === "credit_note" || d.invoiceType === "tax_invoice") &&
        !["void", "draft", "cancelled"].includes(d.status)
    )
    .map((d) => ({ ...d, rate: inrRate(d) }));
}

/** Inter-state B2C invoices above this INR value go to B2CL instead of B2CS. */
export const B2CL_THRESHOLD = parseUnits("100000");

type Section = "b2b" | "export" | "b2cl" | "b2cs";

/** GSTR-1 section of an invoice, or of the invoice a credit note credits. */
function sectionOf(d: GstDocument): Section {
  if (isGstin(d.buyerTaxId)) return "b2b";
  if (d.supplyType === "export") return "export";
  const invoiceTotal = parseUnits(d.againstTotal ?? d.grandTotal) * d.rate;
  return d.supplyType === "inter_state" && invoiceTotal > B2CL_THRESHOLD * RATE_ONE ? "b2cl" : "b2cs";
}

/**
 * Table 8 kind of a line, or null for a taxable one. Zero-rated exports and reverse charge are taxable supplies at 0% here,
 * so they stay in their own sections.
 */
function untaxedKind(d: ExportDocument, l: ExportLine): Exclude<TaxCategory, "taxable"> | null {
  if (d.supplyType === "export" || parseUnits(l.taxRate) !== BigInt(0)) return null;
  if (l.taxCategory) return l.taxCategory === "taxable" ? null : l.taxCategory;
  return d.reverseCharge ? null : "nil_rated";
}

/** Taxable value in INR (14 decimals) per tax rate. Nil-rated, exempt and non-GST lines are reported in table 8 only. */
function byRate(d: GstDocument): Map<string, bigint> {
  const map = new Map<string, bigint>();
  for (const l of d.lines) {
    if (untaxedKind(d, l)) continue;
    const rate = formatUnits(parseUnits(l.taxRate));
    map.set(rate, (map.get(rate) ?? BigInt(0)) + parseUnits(l.taxableValue) * d.rate);
  }
  return map;
}

const totalInr = (d: GstDocument): string => inr2(parseUnits(d.grandTotal) * d.rate);

export function gstr1B2b(docs: readonly ExportDocument[]): string {
  const header = [
    "GSTIN/UIN of Recipient", "Receiver Name", "Invoice Number", "Invoice date", "Invoice Value", "Place Of Supply",
    "Reverse Charge", "Applicable % of Tax Rate", "Invoice Type", "E-Commerce GSTIN", "Rate", "Taxable Value", "Cess Amount",
  ];
  const rows: string[][] = [];
  for (const d of gstDocuments(docs, "invoice").filter((x) => sectionOf(x) === "b2b")) {
    for (const [rate, taxable] of byRate(d)) {
      rows.push([
        t(d.buyerTaxId?.trim().toUpperCase()), t(d.buyerName), t(d.number), t(gstDate(d.date)), totalInr(d),
        t(gstPlaceOfSupply(d.placeOfSupply)), t(d.reverseCharge ? "Y" : "N"), t(""), t("Regular B2B"), t(""),
        n(rate), inr2(taxable), n("0.00"),
      ]);
    }
  }
  return toCsv(header, rows);
}

export function gstr1B2cl(docs: readonly ExportDocument[]): string {
  const header = [
    "Invoice Number", "Invoice date", "Invoice Value", "Place Of Supply", "Applicable % of Tax Rate", "Rate",
    "Taxable Value", "Cess Amount", "E-Commerce GSTIN",
  ];
  const rows: string[][] = [];
  for (const d of gstDocuments(docs, "invoice").filter((x) => sectionOf(x) === "b2cl")) {
    for (const [rate, taxable] of byRate(d)) {
      rows.push([
        t(d.number), t(gstDate(d.date)), totalInr(d), t(gstPlaceOfSupply(d.placeOfSupply)), t(""), n(rate),
        inr2(taxable), n("0.00"), t(""),
      ]);
    }
  }
  return toCsv(header, rows);
}

/** B2CS is a net total: credit notes on small B2C sales have no sheet of their own, they reduce it here. */
export function gstr1B2cs(docs: readonly ExportDocument[]): string {
  const header = ["Type", "Place Of Supply", "Rate", "Applicable % of Tax Rate", "Taxable Value", "Cess Amount", "E-Commerce GSTIN"];
  const agg = new Map<string, { pos: string; rate: string; taxable: bigint }>();
  for (const d of [...gstDocuments(docs, "invoice"), ...gstDocuments(docs, "credit_note")]) {
    if (sectionOf(d) !== "b2cs") continue;
    for (const [rate, taxable] of byRate(d)) {
      const pos = gstPlaceOfSupply(d.placeOfSupply);
      const key = `${pos}|${rate}`;
      const row = agg.get(key) ?? { pos, rate, taxable: BigInt(0) };
      row.taxable += d.docType === "credit_note" ? -taxable : taxable;
      agg.set(key, row);
    }
  }
  const rows = [...agg.values()]
    .sort((a, b) => (a.pos === b.pos ? Number(parseUnits(a.rate) - parseUnits(b.rate)) : a.pos < b.pos ? -1 : 1))
    .map((r) => [t("OE"), t(r.pos), n(r.rate), t(""), inr2(r.taxable), n("0.00"), t("")]);
  return toCsv(header, rows);
}

/** Credit notes to GST-registered buyers. Amounts are positive; "Note Type" C marks the reduction. */
export function gstr1Cdnr(docs: readonly ExportDocument[]): string {
  const header = [
    "GSTIN/UIN of Recipient", "Receiver Name", "Note Number", "Note Date", "Note Type", "Place Of Supply",
    "Reverse Charge", "Note Supply Type", "Note Value", "Applicable % of Tax Rate", "Rate", "Taxable Value", "Cess Amount",
  ];
  const rows: string[][] = [];
  for (const d of gstDocuments(docs, "credit_note").filter((x) => sectionOf(x) === "b2b")) {
    for (const [rate, taxable] of byRate(d)) {
      rows.push([
        t(d.buyerTaxId?.trim().toUpperCase()), t(d.buyerName), t(d.number), t(gstDate(d.date)), t("C"),
        t(gstPlaceOfSupply(d.placeOfSupply)), t(d.reverseCharge ? "Y" : "N"), t("Regular B2B"), totalInr(d), t(""),
        n(rate), inr2(taxable), n("0.00"),
      ]);
    }
  }
  return toCsv(header, rows);
}

/** Credit notes to unregistered buyers on B2CL invoices and exports (with / without IGST paid). */
export function gstr1Cdnur(docs: readonly ExportDocument[]): string {
  const header = [
    "UR Type", "Note Number", "Note Date", "Note Type", "Place Of Supply", "Note Value", "Applicable % of Tax Rate",
    "Rate", "Taxable Value", "Cess Amount",
  ];
  const rows: string[][] = [];
  for (const d of gstDocuments(docs, "credit_note")) {
    const section = sectionOf(d);
    if (section !== "b2cl" && section !== "export") continue;
    const taxed = d.lines.some((l) => parseUnits(l.taxAmount) > BigInt(0));
    const type = section === "b2cl" ? "B2CL" : taxed ? "EXPWP" : "EXPWOP";
    // An export has no Indian place of supply; the portal takes the cell empty.
    const pos = section === "export" ? "" : gstPlaceOfSupply(d.placeOfSupply);
    for (const [rate, taxable] of byRate(d)) {
      rows.push([
        t(type), t(d.number), t(gstDate(d.date)), t("C"), t(pos), totalInr(d), t(""), n(rate), inr2(taxable), n("0.00"),
      ]);
    }
  }
  return toCsv(header, rows);
}

/** Table 8: nil-rated, exempt and non-GST supplies by buyer and state, net of credit notes. Always the four official rows. */
export function gstr1Nil(docs: readonly ExportDocument[]): string {
  const header = ["Description", "Nil Rated Supplies", "Exempted(other than nil rated/non GST supply)", "Non-GST Supplies"];
  const buckets = [
    ["Inter-State supplies to registered persons", "inter:b2b"],
    ["Intra-State supplies to registered persons", "intra:b2b"],
    ["Inter-State supplies to unregistered persons", "inter:b2c"],
    ["Intra-State supplies to unregistered persons", "intra:b2c"],
  ] as const;
  const sums = new Map<string, bigint>();
  for (const d of [...gstDocuments(docs, "invoice"), ...gstDocuments(docs, "credit_note")]) {
    const bucket = `${d.supplyType === "inter_state" ? "inter" : "intra"}:${sectionOf(d) === "b2b" ? "b2b" : "b2c"}`;
    for (const l of d.lines) {
      const kind = untaxedKind(d, l);
      if (!kind) continue;
      const value = parseUnits(l.taxableValue) * d.rate;
      sums.set(`${bucket}:${kind}`, (sums.get(`${bucket}:${kind}`) ?? BigInt(0)) + (d.docType === "credit_note" ? -value : value));
    }
  }
  const cell = (key: string) => inr2(sums.get(key) ?? BigInt(0));
  return toCsv(header, buckets.map(([label, key]) => [t(label), cell(`${key}:nil_rated`), cell(`${key}:exempt`), cell(`${key}:non_gst`)]));
}

const DOCUMENT_NATURE: Record<IssuedSeries["nature"], string> = {
  invoice: "Invoices for outward supply",
  credit_note: "Credit Note",
  delivery_challan: "Delivery Challan in cases other than by way of supply (excluding at S no. 9 to 11)",
};

/** Table 13: documents issued per ERP number series. */
export function gstr1Docs(series: readonly IssuedSeries[]): string {
  const header = ["Nature of Document", "Series Prefix", "Sr. No. From", "Sr. No. To", "Total Number", "Cancelled", "Net Issued"];
  const order: IssuedSeries["nature"][] = ["invoice", "credit_note", "delivery_challan"];
  const rows = [...series]
    .sort((a, b) => order.indexOf(a.nature) - order.indexOf(b.nature) || (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0))
    .map((s) => [
      t(DOCUMENT_NATURE[s.nature]), t(s.prefix), t(s.fromNumber), t(s.toNumber), n(String(s.total)), n(String(s.cancelled)),
      n(String(s.total - s.cancelled)),
    ]);
  return toCsv(header, rows);
}

/** Table 12 HSN summary, net of credit notes: "b2b" = GST-registered buyers (12A), "b2c" = everyone else (12B). */
export function gstr1Hsn(docs: readonly ExportDocument[], buyers: "b2b" | "b2c"): string {
  const header = [
    "HSN", "Description", "UQC", "Total Quantity", "Total Value", "Rate", "Taxable Value", "Integrated Tax Amount",
    "Central Tax Amount", "State/UT Tax Amount", "Cess Amount",
  ];
  type Row = { hsn: string; desc: string; uqc: string; rate: string; qty: bigint; value: bigint; taxable: bigint; igst: bigint; cgst: bigint; sgst: bigint };
  const agg = new Map<string, Row>();
  for (const d of [...gstDocuments(docs, "invoice"), ...gstDocuments(docs, "credit_note")]) {
    if ((sectionOf(d) === "b2b") !== (buyers === "b2b")) continue;
    const sign = d.docType === "credit_note" ? BigInt(-1) : BigInt(1);
    const inr = (value: string) => sign * parseUnits(value) * d.rate;
    for (const l of d.lines) {
      const hsn = l.hsnSac ?? "";
      // Services (SAC, chapter 99) have no unit and no quantity in table 12.
      const service = hsn.startsWith("99");
      const uqc = service ? "NA" : (UQC[(l.uom ?? "ea").toLowerCase()] ?? "OTH-OTHERS");
      const rate = formatUnits(parseUnits(l.taxRate));
      const key = `${hsn}|${uqc}|${rate}`;
      const row = agg.get(key) ?? { hsn, desc: l.description, uqc, rate, qty: BigInt(0), value: BigInt(0), taxable: BigInt(0), igst: BigInt(0), cgst: BigInt(0), sgst: BigInt(0) };
      if (!service) row.qty += sign * parseUnits(l.quantity);
      row.value += inr(l.lineTotal);
      row.taxable += inr(l.taxableValue);
      for (const c of l.components) {
        const a = inr(c.amount);
        if (c.code === "IGST") row.igst += a;
        else if (c.code === "CGST") row.cgst += a;
        else if (c.code === "SGST" || c.code === "UTGST") row.sgst += a;
      }
      agg.set(key, row);
    }
  }
  const rows = [...agg.values()]
    .sort((a, b) =>
      a.hsn !== b.hsn ? (a.hsn < b.hsn ? -1 : 1) : Number(parseUnits(a.rate) - parseUnits(b.rate)) || (a.uqc < b.uqc ? -1 : 1)
    )
    .map((r) => [
      t(r.hsn), t(r.desc.slice(0, 30)), t(r.uqc), n(r.qty), inr2(r.value), n(r.rate), inr2(r.taxable), inr2(r.igst),
      inr2(r.cgst), inr2(r.sgst), n("0.00"),
    ]);
  return toCsv(header, rows);
}

// ---------------------------------------------------------------------------
// Sales register (one row per document line; credit notes negative)
// ---------------------------------------------------------------------------
function sign(d: ExportDocument, v: string): bigint {
  const u = parseUnits(v);
  return d.docType === "credit_note" ? -u : u;
}

function componentSum(l: ExportLine, codes: string[]): bigint {
  return sumUnits(l.components.filter((c) => codes.includes(c.code)).map((c) => parseUnits(c.amount)));
}

export function salesRegister(docs: readonly ExportDocument[], format: AccountingFormat): string {
  const live = docs.filter(
    (d) =>
      !["void", "draft", "cancelled"].includes(d.status) &&
      (d.docType === "credit_note" || !["proforma", "delivery_challan"].includes(d.invoiceType))
  );
  switch (format) {
    case "tally": {
      const header = [
        "Voucher Date", "Voucher Type", "Voucher Number", "Party Name", "Party GSTIN", "Place of Supply", "Stock Item",
        "HSN/SAC", "Quantity", "Rate", "Taxable Amount", "IGST", "CGST", "SGST", "Other Tax", "Line Total", "Currency",
      ];
      const rows = live.flatMap((d) =>
        d.lines.map((l) => {
          const s = (v: bigint) => (d.docType === "credit_note" ? -v : v);
          const gst = componentSum(l, ["IGST", "CGST", "SGST", "UTGST"]);
          return [
            t(dmy(d.date)), t(d.docType === "credit_note" ? "Credit Note" : "Sales"), t(d.number), t(d.buyerName ?? "Cash"),
            t(d.buyerTaxId), t(d.placeOfSupply), t(l.description), t(l.hsnSac), n(l.quantity), m2(l.unitPrice),
            m2(sign(d, l.taxableValue)), m2(s(componentSum(l, ["IGST"]))), m2(s(componentSum(l, ["CGST"]))),
            m2(s(componentSum(l, ["SGST", "UTGST"]))), m2(s(parseUnits(l.taxAmount) - gst)), m2(sign(d, l.lineTotal)),
            t(d.currency),
          ];
        })
      );
      return toCsv(header, rows);
    }
    case "zoho_books": {
      const header = [
        "Invoice Date", "Invoice Number", "Invoice Status", "Customer Name", "GST Identification Number (GSTIN)",
        "Place of Supply", "Currency Code", "Exchange Rate", "Item Name", "SKU", "HSN/SAC", "Quantity", "Item Price",
        "Discount Amount", "Item Tax %", "Item Tax Amount", "Item Total", "Due Date",
      ];
      const rows = live.filter((d) => d.docType === "invoice").flatMap((d) =>
        d.lines.map((l) => [
          t(d.date), t(d.number), t(d.status), t(d.buyerName ?? "Walk-in customer"), t(d.buyerTaxId), t(d.placeOfSupply),
          t(d.currency), n(d.exchangeRate ?? "1"), t(l.description), t(l.sku), t(l.hsnSac), n(l.quantity), m2(l.unitPrice),
          m2(l.discount), n(formatUnits(parseUnits(l.taxRate))), m2(l.taxAmount), m2(l.lineTotal), t(d.dueDate ?? ""),
        ])
      );
      return toCsv(header, rows);
    }
    case "xero": {
      const header = [
        "*ContactName", "*InvoiceNumber", "*InvoiceDate", "*DueDate", "Description", "*Quantity", "*UnitAmount", "Discount",
        "*AccountCode", "*TaxType", "TaxAmount", "Currency",
      ];
      const rows = live.flatMap((d) =>
        d.lines.map((l) => [
          t(d.buyerName ?? "Walk-in customer"), t(d.number), t(dmy(d.date, "/")), t(dmy(d.dueDate ?? d.date, "/")),
          t(l.description), n(d.docType === "credit_note" ? `-${formatUnits(parseUnits(l.quantity))}` : l.quantity),
          m2(l.unitPrice), m2(l.discount), t("200"), t(`Tax ${formatUnits(parseUnits(l.taxRate))}%`),
          m2(sign(d, l.taxAmount)), t(d.currency),
        ])
      );
      return toCsv(header, rows);
    }
    case "quickbooks": {
      const header = [
        "InvoiceNo", "Customer", "InvoiceDate", "DueDate", "Item(Product/Service)", "ItemDescription", "ItemQuantity",
        "ItemRate", "ItemAmount", "ItemTaxCode", "ItemTaxAmount", "Currency",
      ];
      const rows = live.flatMap((d) =>
        d.lines.map((l) => [
          t(d.number), t(d.buyerName ?? "Walk-in customer"), t(dmy(d.date, "/")), t(dmy(d.dueDate ?? d.date, "/")),
          t(l.sku ?? l.description), t(l.description), n(l.quantity), m2(l.unitPrice), m2(sign(d, l.taxableValue)),
          t(`${formatUnits(parseUnits(l.taxRate))}%`), m2(sign(d, l.taxAmount)), t(d.currency),
        ])
      );
      return toCsv(header, rows);
    }
    default: {
      const header = [
        "document_type", "number", "date", "due_date", "status", "source", "channel", "buyer_name", "buyer_tax_id",
        "place_of_supply", "supply_type", "reverse_charge", "currency", "exchange_rate", "line_no", "sku", "description",
        "hsn_sac", "quantity", "unit_price", "discount", "taxable_value", "tax_rate", "tax_amount", "line_total",
        "document_total", "base_document_total", "against_number",
      ];
      const rows = live.flatMap((d) =>
        d.lines.map((l, i) => [
          t(d.docType), t(d.number), t(d.date), t(d.dueDate), t(d.status), t(d.source), t(d.channel), t(d.buyerName),
          t(d.buyerTaxId), t(d.placeOfSupply), t(d.supplyType), t(d.reverseCharge ? "Y" : "N"), t(d.currency),
          n(d.exchangeRate ?? "1"), n(String(i + 1)), t(l.sku), t(l.description), t(l.hsnSac), n(l.quantity),
          n(l.unitPrice), n(l.discount), n(sign(d, l.taxableValue)), n(l.taxRate), n(sign(d, l.taxAmount)),
          n(sign(d, l.lineTotal)), n(sign(d, d.grandTotal)), d.baseGrandTotal ? n(sign(d, d.baseGrandTotal)) : t(""),
          t(d.againstNumber),
        ])
      );
      return toCsv(header, rows);
    }
  }
}

/** `gstr1_docs` is built from number series, not documents: see gstr1Docs. */
export function buildAccountingExport(kind: Exclude<ExportKind, "gstr1_docs">, format: AccountingFormat, docs: readonly ExportDocument[]): string {
  switch (kind) {
    case "gstr1_b2b":
      return gstr1B2b(docs);
    case "gstr1_b2cl":
      return gstr1B2cl(docs);
    case "gstr1_b2cs":
      return gstr1B2cs(docs);
    case "gstr1_cdnr":
      return gstr1Cdnr(docs);
    case "gstr1_cdnur":
      return gstr1Cdnur(docs);
    case "gstr1_nil":
      return gstr1Nil(docs);
    case "gstr1_hsn_b2b":
      return gstr1Hsn(docs, "b2b");
    case "gstr1_hsn_b2c":
      return gstr1Hsn(docs, "b2c");
    default:
      return salesRegister(docs, format);
  }
}
