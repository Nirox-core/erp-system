/** Settlement statement CSV: import (one row per statement line) and formula-safe export. Pure. */
import { csvLine, moneyCell, readCsvTable, referenceCell, type CsvResult, type CsvRowError } from "./csv-core.ts";
import { SETTLEMENT_LINE_TYPES, type SettlementLine, type SettlementLineType } from "./settlement-math.ts";

export const SETTLEMENT_MAX_LINES = 2000;
export const SETTLEMENT_CSV_HEADERS = [
  "line_type", "order_id", "gross_amount", "commission", "platform_fee", "shipping_charge", "return_deduction", "tax_withheld",
  "other_adjustment", "expected_commission",
] as const;

const AMOUNTS = [
  ["gross_amount", "grossAmount"], ["commission", "commission"], ["platform_fee", "platformFee"], ["shipping_charge", "shippingCharge"],
  ["return_deduction", "returnDeduction"], ["tax_withheld", "taxWithheld"], ["other_adjustment", "otherAdjustment"],
] as const;

export function parseSettlementCsv(text: string): CsvResult<SettlementLine> {
  const table = readCsvTable(text, { headers: SETTLEMENT_CSV_HEADERS, required: ["line_type", "order_id", "gross_amount", "commission"], maxRows: SETTLEMENT_MAX_LINES });
  if (!table.ok) return table;
  const errors: CsvRowError[] = [];
  const rows = table.rows.map((cells, i) => {
    const bad = (field: string, code: string) => errors.push({ row: i + 1, field, code });
    const lineType = (cells.get("line_type") || "sale").toLowerCase();
    if (!(SETTLEMENT_LINE_TYPES as readonly string[]).includes(lineType)) bad("line_type", "invalid_line_type");
    const orderCell = cells.get("order_id") ?? "";
    const externalOrderId = orderCell === "" ? null : referenceCell(orderCell, 120);
    if (orderCell !== "" && externalOrderId === null) bad("order_id", "invalid_reference");
    if (orderCell === "" && lineType !== "adjustment") bad("order_id", "required");
    const line: SettlementLine = {
      lineType: lineType as SettlementLineType, externalOrderId, grossAmount: "0", commission: "0", platformFee: "0", shippingCharge: "0",
      returnDeduction: "0", taxWithheld: "0", otherAdjustment: "0", expectedCommission: null,
    };
    for (const [header, key] of AMOUNTS) {
      const raw = cells.get(header) ?? "";
      if (raw === "") continue;
      const value = moneyCell(raw, header === "other_adjustment");
      if (value === null) bad(header, "invalid_amount");
      else line[key] = value;
    }
    const agreed = cells.get("expected_commission") ?? "";
    if (agreed !== "") {
      line.expectedCommission = moneyCell(agreed);
      if (line.expectedCommission === null) bad("expected_commission", "invalid_amount");
    }
    return line;
  });
  return errors.length > 0 ? { ok: false, errors: errors.slice(0, 100) } : { ok: true, rows };
}

export type SettlementExportLine = SettlementLine & { netAmount: string; erpGross: string | null; flags: readonly string[] };

export function settlementCsv(
  header: { channel: string; settlementRef: string; currency: string },
  lines: readonly SettlementExportLine[]
): string {
  const head = ["channel", "settlement_ref", "currency", ...SETTLEMENT_CSV_HEADERS, "net_amount", "erp_gross", "flags"].join(",");
  const body = lines.map((l) =>
    csvLine([
      { text: header.channel }, { text: header.settlementRef }, { text: header.currency }, { text: l.lineType }, { text: l.externalOrderId },
      { number: l.grossAmount }, { number: l.commission }, { number: l.platformFee }, { number: l.shippingCharge }, { number: l.returnDeduction },
      { number: l.taxWithheld }, { number: l.otherAdjustment }, { number: l.expectedCommission }, { number: l.netAmount }, { number: l.erpGross },
      { text: l.flags.join("|") },
    ])
  );
  return [head, ...body].join("\r\n") + "\r\n";
}
