/** RFC 4180 CSV with spreadsheet formula-injection guards. Pure, so it is unit-testable. */

export type CsvAuditRow = {
  createdAt: string;
  action: string;
  status: string;
  entityType: string;
  entityId: string | null;
  actorUserId: string | null;
  summary: string | null;
};

const CSV_HEADER = [
  "created_at",
  "action",
  "status",
  "entity_type",
  "entity_id",
  "actor_user_id",
  "summary",
];

// Excel / Sheets treat these as a formula, also after leading whitespace.
// A leading tab or CR can itself start a formula in some importers.
const FORMULA_START = /^(?:\s*[=+\-@]|[\t\r])/;
const NEEDS_QUOTES = /[",\r\n\t]|^\s|\s$/;

export function csvCell(value: string): string {
  const cell = FORMULA_START.test(value) ? `'${value}` : value;
  if (NEEDS_QUOTES.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

export function toCsv(rows: CsvAuditRow[]): string {
  const lines = [CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push(
      [
        row.createdAt,
        row.action,
        row.status,
        row.entityType,
        row.entityId ?? "",
        row.actorUserId ?? "",
        row.summary ?? "",
      ]
        .map(csvCell)
        .join(",")
    );
  }
  // RFC 4180 record separator.
  return lines.join("\r\n") + "\r\n";
}
