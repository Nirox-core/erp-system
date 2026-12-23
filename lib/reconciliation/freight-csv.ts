/** Carrier bill / COD remittance CSV, one row per AWB (pure). */
import { dateCell, moneyCell, readCsvTable, referenceCell, type CsvResult, type CsvRowError } from "./csv-core.ts";

export const FREIGHT_MAX_ROWS = 1000;
export const FREIGHT_CSV_HEADERS = ["awb", "billed_amount", "billed_weight_kg", "bill_reference", "cod_remitted_amount", "cod_remitted_at"] as const;

export type FreightBillRow = {
  shipmentId?: string;
  awb?: string;
  billedAmount?: string;
  billedWeightKg?: string;
  billReference?: string;
  codRemittedAmount?: string;
  codRemittedAt?: string;
};

export function parseFreightCsv(text: string): CsvResult<FreightBillRow> {
  const table = readCsvTable(text, { headers: FREIGHT_CSV_HEADERS, required: ["awb"], maxRows: FREIGHT_MAX_ROWS });
  if (!table.ok) return table;
  const errors: CsvRowError[] = [];
  const seen = new Set<string>();
  const rows = table.rows.map((cells, i) => {
    const row: FreightBillRow = {};
    const read = <K extends keyof FreightBillRow>(header: string, key: K, parse: (v: string) => string | null, code: string) => {
      const raw = cells.get(header) ?? "";
      if (raw === "") return;
      const value = parse(raw);
      if (value === null) errors.push({ row: i + 1, field: header, code });
      else row[key] = value;
    };
    read("awb", "awb", (v) => (/^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$/.test(v) ? v : null), "invalid_awb");
    read("billed_amount", "billedAmount", (v) => moneyCell(v), "invalid_amount");
    read("billed_weight_kg", "billedWeightKg", (v) => (/^\d{1,6}(\.\d{1,4})?$/.test(v) ? v : null), "invalid_weight");
    read("bill_reference", "billReference", (v) => referenceCell(v, 80), "invalid_reference");
    read("cod_remitted_amount", "codRemittedAmount", (v) => moneyCell(v), "invalid_amount");
    read("cod_remitted_at", "codRemittedAt", dateCell, "invalid_date");
    if ((cells.get("awb") ?? "") === "") errors.push({ row: i + 1, field: "awb", code: "required" });
    if (row.awb && seen.has(row.awb)) errors.push({ row: i + 1, field: "awb", code: "duplicate" });
    if (row.awb) seen.add(row.awb);
    if (!["billed_amount", "billed_weight_kg", "cod_remitted_amount"].some((h) => (cells.get(h) ?? "") !== "")) {
      errors.push({ row: i + 1, field: "row", code: "nothing_to_record" });
    }
    return row;
  });
  return errors.length > 0 ? { ok: false, errors: errors.slice(0, 100) } : { ok: true, rows };
}
