/** Shared CSV reading / writing for reconciliation files (pure). */
import { csvCell } from "../audit/csv.ts";
import { CsvParseFailure, parseCsv } from "../catalog/csv-import.ts";

export const RECON_CSV_MAX_BYTES = 2 * 1024 * 1024;

export type CsvRowError = { row: number; field: string; code: string };
export type CsvFileError = "binary" | "too_many_rows" | "too_large" | "no_data_rows" | "unknown_column" | "duplicate_column" | "missing_column" | "malformed";
export type CsvResult<T> = { ok: true; rows: T[] } | { ok: false; fileError?: CsvFileError; detail?: string; errors: CsvRowError[] };

/** Header names are fixed; cells are returned by header. Extra cells in a row are an error, never dropped. */
export function readCsvTable(
  text: string,
  opts: { headers: readonly string[]; required: readonly string[]; maxRows: number }
): { ok: true; rows: Map<string, string>[] } | { ok: false; fileError: CsvFileError; detail?: string; errors: CsvRowError[] } {
  const fail = (fileError: CsvFileError, detail?: string) => ({ ok: false as const, fileError, detail, errors: [] });
  if (new TextEncoder().encode(text).byteLength > RECON_CSV_MAX_BYTES) return fail("too_large");
  let records: string[][];
  try {
    records = parseCsv(text, opts.maxRows + 1);
  } catch (err) {
    if (!(err instanceof CsvParseFailure)) throw err;
    return fail(err.code === "binary" || err.code === "too_many_rows" ? err.code : "malformed");
  }
  const header = (records[0] ?? []).map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  for (const [i, h] of header.entries()) {
    if (!opts.headers.includes(h)) return fail("unknown_column", h.slice(0, 40));
    if (header.indexOf(h) !== i) return fail("duplicate_column", h);
  }
  const missing = opts.required.find((h) => !header.includes(h));
  if (missing) return fail("missing_column", missing);
  const data = records.slice(1);
  if (data.length === 0) return fail("no_data_rows");
  const errors = data.flatMap((cells, i) => (cells.length > header.length ? [{ row: i + 1, field: "row", code: "too_many_cells" }] : []));
  if (errors.length > 0) return { ok: false, fileError: "malformed", errors };
  return { ok: true, rows: data.map((cells) => new Map(header.map((h, i) => [h, (cells[i] ?? "").trim()]))) };
}

const MONEY = /^\d{1,10}(\.\d{1,4})?$/;
const SIGNED_MONEY = /^-?\d{1,10}(\.\d{1,4})?$/;

/** Plain decimals only: a formula, currency sign or thousands separator is reported, not guessed at. */
export function moneyCell(value: string, signed = false): string | null {
  return (signed ? SIGNED_MONEY : MONEY).test(value) ? value : null;
}

/** A reference typed by a marketplace or carrier. Spreadsheet formula starters are refused. */
export function referenceCell(value: string, max: number): string | null {
  return value.length > 0 && value.length <= max && /^[\x20-\x7E]+$/.test(value) && !/^[=+\-@]/.test(value) ? value : null;
}

export function dateCell(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value) ? value : null;
}

/** Text cells are formula-escaped; numbers must look like NUMERIC::text and stay numeric (also when negative). */
export function csvLine(cells: readonly ({ text: string | null } | { number: string | null })[]): string {
  return cells
    .map((c) => {
      if ("text" in c) return csvCell(c.text ?? "");
      if (c.number === null) return "";
      if (!/^-?\d+(\.\d+)?$/.test(c.number)) throw new Error("Unexpected non-numeric export value");
      return c.number;
    })
    .join(",");
}
