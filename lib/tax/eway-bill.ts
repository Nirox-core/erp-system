/**
 * NIC e-way bill (pure, node-testable): when one is needed, what is still missing, and the bulk-upload JSON for the
 * portal's "Generate Bulk" page. All amounts are exact decimals in INR, rounded once per field.
 *
 * KNOWN BOUNDARY: field names follow the NIC bulk format, version 1.0.0621. NIC's documentation refuses automated access,
 * so check the first file with NIC's own JSON validation before relying on it.
 */
import { GST_STATES, isGstin, UQC } from "../exports/accounting.ts";
import { divRound, formatUnits, parseUnits, sumUnits } from "../money/decimal.ts";

/** An e-way bill is needed above this consignment value (CGST rule 138). Exactly 50,000 needs none. */
export const EWAY_BILL_THRESHOLD_INR = "50000";
export const EWAY_BILL_VERSION = "1.0.0621";
export const EWAY_MAX_DISTANCE_KM = 4000;

export const TRANSPORT_MODES = ["road", "rail", "air", "ship"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];
export const VEHICLE_TYPES = ["regular", "over_dimensional"] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
export const VEHICLE_NUMBER = /^[A-Z0-9]{7,15}$/;
/** GSTIN or the 15-character TRANSIN of a transporter without one. */
export const TRANSPORTER_ID = /^[0-9]{2}[A-Z0-9]{13}$/;
export const TRANSPORT_DOC_NO = /^[A-Za-z0-9/-]{1,15}$/;

const TRANS_MODE: Record<TransportMode, string> = { road: "1", rail: "2", air: "3", ship: "4" };

export type EwayParty = { name: string | null; gstin: string | null };
export type EwayAddress = { line1: string | null; line2: string | null; city: string | null; stateCode: string | null; postalCode: string | null };

export type EwayTransport = {
  mode: TransportMode | null;
  distanceKm: number | null;
  vehicleNumber: string | null;
  vehicleType: VehicleType | null;
  transporterId: string | null;
  transporterName: string | null;
  docNo: string | null;
  /** YYYY-MM-DD */
  docDate: string | null;
};

export type EwayLine = {
  description: string;
  hsnSac: string | null;
  uom: string | null;
  quantity: string;
  taxableValue: string;
  components: { code: string; rate: string; amount: string }[];
};

export type EwayDocument = {
  number: string;
  /** YYYY-MM-DD in the workspace's time zone. */
  date: string;
  type: "tax_invoice" | "delivery_challan";
  status: string;
  source: string;
  taxRegime: string | null;
  supplyType: string | null;
  currency: string;
  baseCurrency: string | null;
  exchangeRate: string | null;
  grandTotal: string;
  seller: EwayParty;
  /** State the seller is registered in (GSTIN state, else the tax profile's home state). */
  sellerStateCode: string | null;
  /** Where the goods leave from. */
  dispatch: EwayAddress;
  buyer: EwayParty;
  /** State the buyer is billed in (GSTIN state, else place of supply). */
  buyerStateCode: string | null;
  shipTo: EwayAddress;
  transport: EwayTransport;
  lines: EwayLine[];
};

export type EwayIssueCode = "required" | "invalid" | "too_long" | "before_document";
/** `field` names the input to correct, `lines.0.hsnSac` for the first line. */
export type EwayIssue = { field: string; code: EwayIssueCode };

export type EwayBlock = "not_india" | "document_state" | "export" | "rate_missing" | "below_threshold";
export type EwayResult =
  | { ok: true; payload: EwayPayload }
  | { ok: false; reason: EwayBlock; issues: [] }
  | { ok: false; reason: "incomplete"; issues: EwayIssue[] };

type EwayItem = {
  itemNo: number;
  productName: string;
  productDesc: string;
  hsnCode: number;
  quantity: number;
  qtyUnit: string;
  taxableAmount: number;
  sgstRate: number;
  cgstRate: number;
  igstRate: number;
  cessRate: number;
  cessNonAdvol: number;
};

export type EwayPayload = {
  version: string;
  billLists: {
    userGstin: string;
    supplyType: "O";
    subSupplyType: number;
    subSupplyDesc: string;
    docType: "INV" | "CHL";
    docNo: string;
    docDate: string;
    transType: 1 | 2 | 3 | 4;
    fromGstin: string;
    fromTrdName: string;
    fromAddr1: string;
    fromAddr2: string;
    fromPlace: string;
    fromPincode: number;
    fromStateCode: number;
    actualFromStateCode: number;
    toGstin: string;
    toTrdName: string;
    toAddr1: string;
    toAddr2: string;
    toPlace: string;
    toPincode: number;
    toStateCode: number;
    actualToStateCode: number;
    totalValue: number;
    cgstValue: number;
    sgstValue: number;
    igstValue: number;
    cessValue: number;
    TotNonAdvolVal: number;
    OthValue: number;
    totInvValue: number;
    transMode: string;
    transDistance: string;
    transporterName: string;
    transporterId: string;
    transDocNo: string;
    transDocDate: string;
    vehicleNo: string;
    vehicleType: "R" | "O" | "";
    mainHsnCode: number;
    itemList: EwayItem[];
  }[];
};

/** Exact amounts at 14 decimals (4 for the amount, 10 for the locked exchange rate). */
const RATE_ONE = BigInt(10) ** BigInt(10);

function rateToInr(d: Pick<EwayDocument, "currency" | "baseCurrency" | "exchangeRate">): bigint | null {
  if (d.currency === "INR") return RATE_ONE;
  const m = d.baseCurrency === "INR" ? /^(\d{1,10})(?:\.(\d{1,10}))?$/.exec(d.exchangeRate?.trim() ?? "") : null;
  const rate = m ? BigInt(m[1]) * RATE_ONE + BigInt((m[2] ?? "").padEnd(10, "0")) : BigInt(0);
  return rate > BigInt(0) ? rate : null;
}

/** Paise as units of 1/10,000 INR. */
const roundInr = (exact: bigint): bigint => divRound(exact, RATE_ONE * BigInt(100)) * BigInt(100);

/** INR value of a consignment as a decimal string, or null without a locked INR rate. */
export function consignmentValueInr(d: Pick<EwayDocument, "currency" | "baseCurrency" | "exchangeRate" | "grandTotal">): string | null {
  const rate = rateToInr(d);
  return rate === null ? null : formatUnits(roundInr(parseUnits(d.grandTotal) * rate), 2);
}

/** Why no e-way bill applies to this document, or null when one is needed. */
export function ewayBillBlock(
  d: Pick<EwayDocument, "currency" | "baseCurrency" | "exchangeRate" | "grandTotal" | "taxRegime" | "supplyType" | "status" | "source">
): EwayBlock | null {
  if (d.taxRegime !== "IN_GST") return "not_india";
  if (d.source !== "erp" || d.status === "void" || d.status === "draft") return "document_state";
  if (d.supplyType === "export") return "export";
  const value = consignmentValueInr(d);
  if (value === null) return "rate_missing";
  return parseUnits(value) > parseUnits(EWAY_BILL_THRESHOLD_INR) ? null : "below_threshold";
}

export type EwayNeed = "required" | "not_required" | "unknown" | "export";

/** What a person has to do about this document. Same rule as app.rpc_order_eway_bills, which the warehouse sees. */
export function ewayBillNeed(d: Parameters<typeof ewayBillBlock>[0]): EwayNeed {
  const block = ewayBillBlock(d.supplyType === "export" ? { ...d, supplyType: null } : d);
  if (block !== null && block !== "rate_missing") return "not_required";
  if (d.supplyType === "export") return "export";
  return block === null ? "required" : "unknown";
}

/** Letter codes used in addresses (ISO 3166-2:IN, old and new spellings) -> GST state code. */
const STATE_LETTERS: Record<string, string> = {
  JK: "01", HP: "02", PB: "03", CH: "04", UK: "05", UT: "05", HR: "06", DL: "07", RJ: "08", UP: "09", BR: "10", SK: "11", AR: "12", NL: "13",
  MN: "14", MZ: "15", TR: "16", ML: "17", AS: "18", WB: "19", JH: "20", OD: "21", OR: "21", CG: "22", CT: "22", MP: "23", GJ: "24", DH: "26",
  DN: "26", DD: "26", MH: "27", KA: "29", GA: "30", LD: "31", KL: "32", TN: "33", PY: "34", AN: "35", TS: "36", TG: "36", AP: "37", LA: "38",
};

/** GST state code of an address region written as a number ("27"), letters ("MH", "IN-MH") or a name ("Maharashtra"). */
export function gstStateCode(region: string | null | undefined): string | null {
  const r = region?.trim().toLowerCase();
  if (!r) return null;
  if (/^\d{1,2}$/.test(r)) return Object.hasOwn(GST_STATES, r.padStart(2, "0")) ? r.padStart(2, "0") : null;
  const letters = r.replace(/^in-/, "").toUpperCase();
  if (Object.hasOwn(STATE_LETTERS, letters)) return STATE_LETTERS[letters] ?? null;
  return Object.entries(GST_STATES).find(([, name]) => name.toLowerCase() === r)?.[0] ?? null;
}

const isState = (code: string | null): boolean => !!code && code !== "96" && Object.hasOwn(GST_STATES, code);
const isPin = (pin: string | null): boolean => !!pin && /^[1-9]\d{5}$/.test(pin);
/** SAC codes (chapter 99) are services: they are not transported. */
const isService = (hsn: string | null): boolean => !!hsn && hsn.startsWith("99");

function dmy(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

/** Every field that is missing or wrong, in form order; empty = the JSON can be built. */
export function ewayBillIssues(d: EwayDocument): EwayIssue[] {
  const issues: EwayIssue[] = [];
  const add = (field: string, code: EwayIssueCode) => issues.push({ field, code });
  const need = (field: string, value: string | null, valid?: (v: string) => boolean) => {
    if (!value?.trim()) add(field, "required");
    else if (valid && !valid(value)) add(field, "invalid");
  };
  if (d.number.length > 16) add("docNo", "too_long");
  else if (!/^[A-Za-z0-9/-]+$/.test(d.number)) add("docNo", "invalid");

  need("seller.gstin", d.seller.gstin, isGstin);
  need("seller.name", d.seller.name);
  need("seller.state", d.sellerStateCode, isState);
  need("buyer.name", d.buyer.name);
  if (d.buyer.gstin && !isGstin(d.buyer.gstin)) add("buyer.gstin", "invalid");
  need("buyer.state", d.buyerStateCode, isState);
  for (const [side, a] of [["dispatch", d.dispatch], ["shipTo", d.shipTo]] as const) {
    need(`${side}.address`, a.line1);
    need(`${side}.place`, a.city);
    need(`${side}.state`, a.stateCode, isState);
    need(`${side}.pin`, a.postalCode, isPin);
  }

  const tr = d.transport;
  if (!tr.mode) add("transport.mode", "required");
  if (tr.distanceKm === null) add("transport.distanceKm", "required");
  else if (!Number.isInteger(tr.distanceKm) || tr.distanceKm < 1 || tr.distanceKm > EWAY_MAX_DISTANCE_KM) add("transport.distanceKm", "invalid");
  if (tr.transporterId && !TRANSPORTER_ID.test(tr.transporterId)) add("transport.transporterId", "invalid");
  if (tr.vehicleNumber && !VEHICLE_NUMBER.test(tr.vehicleNumber)) add("transport.vehicleNumber", "invalid");
  if (tr.docNo && !TRANSPORT_DOC_NO.test(tr.docNo)) add("transport.docNo", "invalid");
  // By road: the vehicle, or a transporter who enters it later. Otherwise the railway receipt, airway bill or bill of lading.
  if (tr.mode === "road" && !tr.vehicleNumber && !tr.transporterId) add("transport.vehicleNumber", "required");
  if (tr.mode && tr.mode !== "road") {
    if (!tr.docNo) add("transport.docNo", "required");
    if (!tr.docDate) add("transport.docDate", "required");
  }
  if (tr.docDate && tr.docDate < d.date) add("transport.docDate", "before_document");

  if (d.lines.length === 0 || d.lines.every((l) => isService(l.hsnSac))) add("lines", "required");
  d.lines.forEach((l, i) => {
    need(`lines.${i}.hsnSac`, l.hsnSac, (v) => /^\d{4}(\d{2}){0,2}$/.test(v));
  });
  return issues;
}

/** An amount or rate with few enough digits that the JSON number prints exactly as the decimal. */
const num = (units: bigint): number => Number(formatUnits(units));

export function buildEwayBill(d: EwayDocument): EwayResult {
  const block = ewayBillBlock(d);
  if (block) return { ok: false, reason: block, issues: [] };
  const issues = ewayBillIssues(d);
  const rate = rateToInr(d);
  if (issues.length > 0 || rate === null) return { ok: false, reason: "incomplete", issues };

  const inr = (value: string) => roundInr(parseUnits(value) * rate);
  const taxOf = (codes: readonly string[]) =>
    roundInr(sumUnits(d.lines.flatMap((l) => l.components.filter((c) => codes.includes(c.code)).map((c) => parseUnits(c.amount)))) * rate);
  const taxable = roundInr(sumUnits(d.lines.map((l) => parseUnits(l.taxableValue))) * rate);
  const cgst = taxOf(["CGST"]);
  const sgst = taxOf(["SGST", "UTGST"]);
  const igst = taxOf(["IGST"]);
  const total = inr(d.grandTotal);
  const text = (value: string | null, max: number) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const lineRate = (l: EwayLine, codes: readonly string[]) => num(sumUnits(l.components.filter((c) => codes.includes(c.code)).map((c) => parseUnits(c.rate))));
  const largest = d.lines
    .filter((l) => !isService(l.hsnSac))
    .reduce((a, b) => (parseUnits(b.taxableValue) > parseUnits(a.taxableValue) ? b : a));

  const shipElsewhere = d.shipTo.stateCode !== d.buyerStateCode;
  const dispatchElsewhere = d.dispatch.stateCode !== d.sellerStateCode;
  const sellerGstin = d.seller.gstin?.trim().toUpperCase() ?? "";
  const byRoad = d.transport.mode === "road";

  return {
    ok: true,
    payload: {
      version: EWAY_BILL_VERSION,
      billLists: [
        {
          userGstin: sellerGstin,
          supplyType: "O",
          // 1 = supply, 8 = others: a challan moves goods without an invoice.
          subSupplyType: d.type === "tax_invoice" ? 1 : 8,
          subSupplyDesc: d.type === "tax_invoice" ? "" : "Delivery challan",
          docType: d.type === "tax_invoice" ? "INV" : "CHL",
          docNo: d.number,
          docDate: dmy(d.date),
          transType: shipElsewhere ? (dispatchElsewhere ? 4 : 2) : dispatchElsewhere ? 3 : 1,
          fromGstin: sellerGstin,
          fromTrdName: text(d.seller.name, 100),
          fromAddr1: text(d.dispatch.line1, 120),
          fromAddr2: text(d.dispatch.line2, 120),
          fromPlace: text(d.dispatch.city, 50),
          fromPincode: Number(d.dispatch.postalCode),
          fromStateCode: Number(d.sellerStateCode),
          actualFromStateCode: Number(d.dispatch.stateCode),
          toGstin: d.buyer.gstin ? d.buyer.gstin.trim().toUpperCase() : "URP",
          toTrdName: text(d.buyer.name, 100),
          toAddr1: text(d.shipTo.line1, 120),
          toAddr2: text(d.shipTo.line2, 120),
          toPlace: text(d.shipTo.city, 50),
          toPincode: Number(d.shipTo.postalCode),
          toStateCode: Number(d.buyerStateCode),
          actualToStateCode: Number(d.shipTo.stateCode),
          totalValue: num(taxable),
          cgstValue: num(cgst),
          sgstValue: num(sgst),
          igstValue: num(igst),
          cessValue: 0,
          TotNonAdvolVal: 0,
          // Shipping, rounding and the paise lost in conversion, so the parts always add up to the total.
          OthValue: num(total - taxable - cgst - sgst - igst),
          totInvValue: num(total),
          transMode: d.transport.mode ? TRANS_MODE[d.transport.mode] : "",
          transDistance: String(d.transport.distanceKm),
          transporterName: text(d.transport.transporterName, 100),
          transporterId: d.transport.transporterId ?? "",
          transDocNo: d.transport.docNo ?? "",
          transDocDate: d.transport.docDate ? dmy(d.transport.docDate) : "",
          vehicleNo: byRoad ? d.transport.vehicleNumber ?? "" : "",
          vehicleType: byRoad && d.transport.vehicleNumber ? (d.transport.vehicleType === "over_dimensional" ? "O" : "R") : "",
          mainHsnCode: Number(largest.hsnSac),
          itemList: d.lines.map((l, i) => ({
            itemNo: i + 1,
            productName: text(l.description, 100),
            productDesc: text(l.description, 100),
            hsnCode: Number(l.hsnSac),
            quantity: num(parseUnits(l.quantity)),
            qtyUnit: (UQC[(l.uom ?? "ea").toLowerCase()] ?? "OTH-OTHERS").slice(0, 3),
            taxableAmount: num(inr(l.taxableValue)),
            sgstRate: lineRate(l, ["SGST", "UTGST"]),
            cgstRate: lineRate(l, ["CGST"]),
            igstRate: lineRate(l, ["IGST"]),
            cessRate: 0,
            cessNonAdvol: 0,
          })),
        },
      ],
    },
  };
}
