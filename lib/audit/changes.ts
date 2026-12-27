import { formatDate, formatDateTime } from "../format.ts";

/** One changed field of an audit row. A side that was not recorded is undefined; an empty one is null. */
export type FieldChange = { key: string; before?: unknown; after?: unknown };

/** SQL app.redact_audit_json stores a null as {}, so {} reads as empty. */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && Object.keys(value).length === 0;
}

const has = (record: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/** Changed fields of one row, in the order they were recorded. Pass values that stripRestrictedFields already cleaned. */
export function fieldChanges(before: Record<string, unknown>, after: Record<string, unknown>): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const change: FieldChange = { key };
    if (has(before, key)) change.before = isEmpty(before[key]) ? null : before[key];
    if (has(after, key)) change.after = isEmpty(after[key]) ? null : after[key];
    if ((change.before ?? null) === null && (change.after ?? null) === null) continue;
    if (JSON.stringify(change.before) === JSON.stringify(change.after)) continue;
    changes.push(change);
  }
  return changes;
}

export type AuditValueFormat = {
  locale: string;
  timeZone?: string;
  words: { yes: string; no: string; hidden: string; empty: string };
};

const MAX_LENGTH = 160;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** NUMERIC(14,4) as text. Anything else (SKUs, versions, "007") stays exactly as it was stored. */
const NUMERIC_4 = /^-?\d+\.\d{4}$/;
/** Fields that hold a code such as pending_margin_approval. */
const CODE_KEY = /(^|_)(status|state|mode|type|stage|reason|condition|action)$/;

/** snake_case or camelCase key -> "Sentence case", for fields without a label of their own. */
export function humanizeKey(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

function formatText(value: string, key: string, format: AuditValueFormat): string {
  if (value === "[redacted]") return format.words.hidden;
  if (UUID.test(value)) return `#${value.slice(0, 8)}`;
  if (NUMERIC_4.test(value)) return value.replace(/\.?0+$/, "");
  if (DAY.test(value)) return formatDate(value, format.locale, "UTC");
  if (TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))) return formatDateTime(value, format.locale, format.timeZone);
  if (CODE_KEY.test(key) && /^[a-z]+(_[a-z]+)+$/.test(value)) return value.replaceAll("_", " ");
  return value;
}

function formatPart(value: unknown, key: string, format: AuditValueFormat): string {
  if (isEmpty(value)) return format.words.empty;
  if (typeof value === "boolean") return value ? format.words.yes : format.words.no;
  if (typeof value === "string") return formatText(value, key, format);
  if (Array.isArray(value)) return value.map((entry) => formatPart(entry, key, format)).join("; ");
  if (typeof value === "object" && value !== null) {
    return Object.entries(value)
      .filter(([, entry]) => !isEmpty(entry))
      .map(([name, entry]) => `${humanizeKey(name)}: ${formatPart(entry, name, format)}`)
      .join(", ");
  }
  return String(value);
}

/** Readable text of one recorded value; long lists are cut. */
export function formatAuditValue(value: unknown, key: string, format: AuditValueFormat): string {
  const text = formatPart(value, key, format);
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1)}…` : text;
}
