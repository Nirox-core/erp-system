/**
 * Accounting exports (pure, node-testable): GSTR-1 (B2B / B2CL / B2CS / HSN) and a sales
 * register in generic, Tally, Zoho Books, Xero and QuickBooks column layouts.
 *
 * Formula-injection safe: every text cell goes through csvCell; numeric cells must match a strict
 * NUMERIC pattern. Money sums use BigInt (scale 4), never JS floats. GSTR-1 sections only include
 * IN_GST documents. KNOWN BOUNDARY: column layouts follow each tool's published import template;
 * re-verify against the current template before a tenant's first import.
 */
import { csvCell } from "../audit/csv.ts";
import { formatUnits, parseUnits, sumUnits } from "../money/decimal.ts";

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
  exchangeRate: string | null;
  subtotal: string;
  taxTotal: string;
  grandTotal: string;
  baseGrandTotal: string | null;
  againstNumber: string | null;
  lines: ExportLine[];
};

export type AccountingFormat = "generic" | "tally" | "zoho_books" | "xero" | "quickbooks";
export type ExportKind = "gstr1_b2b" | "gstr1_b2cl" | "gstr1_b2cs" | "gstr1_hsn" | "register";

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

const UQC: Record<string, string> = {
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

/** Invoices that count for GSTR-1 (issued / paid, not void, not proforma or challan). */
function gstInvoices(docs: readonly ExportDocument[]): ExportDocument[] {
  return docs.filter(
    (d) =>
      d.docType === "invoice" &&
      d.taxRegime === "IN_GST" &&
      d.invoiceType === "tax_invoice" &&
      !["void", "draft", "cancelled"].includes(d.status)
  );
}

function isB2b(d: ExportDocument): boolean {
  return !!d.buyerTaxId && GSTIN.test(d.buyerTaxId.trim().toUpperCase());
}

/** Inter-state B2C invoices above this value go to B2CL instead of B2CS. */
export const B2CL_THRESHOLD = parseUnits("100000");

function isB2cl(d: ExportDocument): boolean {
  return !isB2b(d) && d.supplyType === "inter_state" && parseUnits(d.grandTotal) > B2CL_THRESHOLD;
}

function byRate(d: ExportDocument): Map<string, bigint> {
  const map = new Map<string, bigint>();
  for (const l of d.lines) {
    const rate = formatUnits(parseUnits(l.taxRate));
    map.set(rate, (map.get(rate) ?? BigInt(0)) + parseUnits(l.taxableValue));
  }
  return map;
}

export function gstr1B2b(docs: readonly ExportDocument[]): string {
  const header = [
    "GSTIN/UIN of Recipient", "Receiver Name", "Invoice Number", "Invoice date", "Invoice Value", "Place Of Supply",
    "Reverse Charge", "Applicable % of Tax Rate", "Invoice Type", "E-Commerce GSTIN", "Rate", "Taxable Value", "Cess Amount",
  ];
  const rows: string[][] = [];
  for (const d of gstInvoices(docs).filter(isB2b)) {
    for (const [rate, taxable] of byRate(d)) {
      rows.push([
        t(d.buyerTaxId?.trim().toUpperCase()), t(d.buyerName), t(d.number), t(gstDate(d.date)), m2(d.grandTotal),
        t(gstPlaceOfSupply(d.placeOfSupply)), t(d.reverseCharge ? "Y" : "N"), t(""), t("Regular B2B"), t(""),
        n(rate), m2(taxable), n("0.00"),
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
  for (const d of gstInvoices(docs).filter(isB2cl)) {
    for (const [rate, taxable] of byRate(d)) {
      rows.push([
        t(d.number), t(gstDate(d.date)), m2(d.grandTotal), t(gstPlaceOfSupply(d.placeOfSupply)), t(""), n(rate),
        m2(taxable), n("0.00"), t(""),
      ]);
    }
  }
  return toCsv(header, rows);
}

export function gstr1B2cs(docs: readonly ExportDocument[]): string {
  const header = ["Type", "Place Of Supply", "Rate", "Applicable % of Tax Rate", "Taxable Value", "Cess Amount", "E-Commerce GSTIN"];
  const agg = new Map<string, { pos: string; rate: string; taxable: bigint }>();
  for (const d of gstInvoices(docs).filter((x) => !isB2b(x) && !isB2cl(x))) {
    for (const [rate, taxable] of byRate(d)) {
      const pos = gstPlaceOfSupply(d.placeOfSupply);
      const key = `${pos}|${rate}`;
      const row = agg.get(key) ?? { pos, rate, taxable: BigInt(0) };
      row.taxable += taxable;
      agg.set(key, row);
    }
  }
  const rows = [...agg.values()]
    .sort((a, b) => (a.pos === b.pos ? Number(parseUnits(a.rate) - parseUnits(b.rate)) : a.pos < b.pos ? -1 : 1))
    .map((r) => [t("OE"), t(r.pos), n(r.rate), t(""), m2(r.taxable), n("0.00"), t("")]);
  return toCsv(header, rows);
}

export function gstr1Hsn(docs: readonly ExportDocument[]): string {
  const header = [
    "HSN", "Description", "UQC", "Total Quantity", "Total Value", "Rate", "Taxable Value", "Integrated Tax Amount",
    "Central Tax Amount", "State/UT Tax Amount", "Cess Amount",
  ];
  type Row = { hsn: string; desc: string; uqc: string; rate: string; qty: bigint; value: bigint; taxable: bigint; igst: bigint; cgst: bigint; sgst: bigint };
  const agg = new Map<string, Row>();
  for (const d of gstInvoices(docs)) {
    for (const l of d.lines) {
      const hsn = l.hsnSac ?? "";
      const uqc = UQC[(l.uom ?? "ea").toLowerCase()] ?? "OTH-OTHERS";
      const rate = formatUnits(parseUnits(l.taxRate));
      const key = `${hsn}|${uqc}|${rate}`;
      const row = agg.get(key) ?? { hsn, desc: l.description, uqc, rate, qty: BigInt(0), value: BigInt(0), taxable: BigInt(0), igst: BigInt(0), cgst: BigInt(0), sgst: BigInt(0) };
      row.qty += parseUnits(l.quantity);
      row.value += parseUnits(l.lineTotal);
      row.taxable += parseUnits(l.taxableValue);
      for (const c of l.components) {
        const a = parseUnits(c.amount);
        if (c.code === "IGST") row.igst += a;
        else if (c.code === "CGST") row.cgst += a;
        else if (c.code === "SGST" || c.code === "UTGST") row.sgst += a;
      }
      agg.set(key, row);
    }
  }
  const rows = [...agg.values()]
    .sort((a, b) => (a.hsn === b.hsn ? Number(parseUnits(a.rate) - parseUnits(b.rate)) : a.hsn < b.hsn ? -1 : 1))
    .map((r) => [
      t(r.hsn), t(r.desc.slice(0, 30)), t(r.uqc), n(r.qty), m2(r.value), n(r.rate), m2(r.taxable), m2(r.igst),
      m2(r.cgst), m2(r.sgst), n("0.00"),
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

export function buildAccountingExport(kind: ExportKind, format: AccountingFormat, docs: readonly ExportDocument[]): string {
  switch (kind) {
    case "gstr1_b2b":
      return gstr1B2b(docs);
    case "gstr1_b2cl":
      return gstr1B2cl(docs);
    case "gstr1_b2cs":
      return gstr1B2cs(docs);
    case "gstr1_hsn":
      return gstr1Hsn(docs);
    default:
      return salesRegister(docs, format);
  }
}
