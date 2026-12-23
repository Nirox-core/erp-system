/**
 * Everything the Copilot says about a result, without a model: display rounding, chart choice, a plain
 * summary, and the check that no number in model prose is invented. Pure and client-safe.
 */
import type { AiChart } from "./contracts.ts";

export type AiCell = string | number | boolean | null;
export type AiColumnType = "number" | "date" | "boolean" | "text";
/** `number` cells are exact decimal strings (or safe integers). */
export type AiResult = { columns: { name: string; type: AiColumnType }[]; rows: AiCell[][]; truncated: boolean };

const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;

/** Rounds a decimal string half away from zero, exactly. Returns the input when it is not a plain decimal. */
export function roundDecimal(value: string, places: number): string {
  const m = DECIMAL.exec(value);
  if (!m) return value;
  const frac = m[3] ?? "";
  let digits = BigInt(m[2] + frac.slice(0, places).padEnd(places, "0"));
  if (frac.length > places && frac[places] >= "5") digits += BigInt(1);
  const text = digits.toString().padStart(places + 1, "0");
  const whole = places ? text.slice(0, -places) : text;
  const rest = places ? text.slice(-places).replace(/0+$/, "") : "";
  const out = rest ? `${whole}.${rest}` : whole;
  return m[1] && /[1-9]/.test(out) ? `-${out}` : out;
}

const canonical = (v: string) => roundDecimal(v.replace(/,/g, "").replace(/^-/, ""), 10);

/** Every number a sentence about this result may contain. */
function allowedNumbers(result: AiResult, context: readonly string[]): Set<string> {
  const out = new Set<string>([canonical(String(result.rows.length))]);
  const addText = (text: string) => {
    for (const n of text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) {
      const plain = n.replace(/,/g, "");
      for (const places of [0, 1, 2, 10]) out.add(canonical(roundDecimal(plain, places)));
    }
  };
  context.forEach(addText);
  result.columns.forEach((c) => addText(c.name));
  for (const row of result.rows) {
    row.forEach((cell, i) => {
      if (cell === null || typeof cell === "boolean") return;
      const text = String(cell);
      if (result.columns[i]?.type === "number" && DECIMAL.test(text)) {
        for (const places of [0, 1, 2, 4]) out.add(canonical(roundDecimal(text, places)));
      } else addText(text);
    });
  }
  return out;
}

/** Numbers in `prose` that the result and the question do not contain. Empty means the prose is safe to show. */
export function inventedNumbers(prose: string, result: AiResult, context: readonly string[]): string[] {
  const allowed = allowedNumbers(result, context);
  return (prose.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,+$/, "")).filter((n) => !allowed.has(canonical(n)));
}

/** The same check for prose about a set of facts that is not a table (digests, forecasts). */
export function inventedNumbersInFacts(prose: string, facts: string): string[] {
  return inventedNumbers(prose, { columns: [], rows: [], truncated: false }, [facts]);
}

export const columnLabel = (name: string) => name.replace(/_/g, " ").trim();
const show = (cell: AiCell, type: AiColumnType) => {
  if (cell === null) return "not available";
  if (type === "number") return roundDecimal(String(cell), 2);
  if (type === "date") return String(cell).slice(0, 10);
  return String(cell);
};

/** Plain-language summary built only from the rows. Used by the simulator and whenever model prose fails the check. */
export function describeResult(title: string, result: AiResult): string {
  const { columns, rows, truncated } = result;
  if (rows.length === 0) return `${title}: no matching records.`;
  const part = (row: AiCell[]) => {
    const label = columns.findIndex((c) => c.type === "text");
    const facts = columns.map((c, i) => ({ c, i })).filter(({ c, i }) => i !== label && c.type !== "text").slice(0, 3)
      .map(({ c, i }) => `${columnLabel(c.name)} ${show(row[i], c.type)}`).join(", ");
    const head = label >= 0 ? show(row[label], "text") : "";
    return head && facts ? `${head} (${facts})` : head || facts;
  };
  const top = rows.slice(0, 3).map(part).filter(Boolean).join("; ");
  const count = rows.length === 1 ? "1 row" : `${rows.length} rows`;
  return `${title}: ${count}${truncated ? " shown, more exist" : ""}. ${rows.length > 3 ? "First rows" : "Result"}: ${top}.`.slice(0, 1500);
}

/** The model proposes a chart; only one that fits the returned columns survives, otherwise a table. */
export function resolveChart(proposed: AiChart, result: AiResult): AiChart {
  const table: AiChart = { type: "table", x: null, series: [] };
  if (proposed.type === "table" || result.rows.length < 2) return table;
  const type = (name: string | null) => result.columns.find((c) => c.name === name)?.type;
  const x = proposed.x && type(proposed.x) && type(proposed.x) !== "number" ? proposed.x : result.columns.find((c) => c.type !== "number")?.name;
  const numeric = result.columns.filter((c) => c.type === "number").map((c) => c.name);
  const picked = proposed.series.filter((s) => numeric.includes(s));
  const series = [...new Set(picked.length ? picked : numeric.slice(0, 1))].slice(0, 4);
  if (!x || series.length === 0) return table;
  if (proposed.type !== "pie") return { type: proposed.type, x, series };
  const at = result.columns.findIndex((c) => c.name === series[0]);
  // A pie needs a few non-negative parts of one whole.
  const fits = result.rows.length <= 12 && result.rows.every((r) => r[at] !== null && !String(r[at]).startsWith("-"));
  return { type: fits ? "pie" : "bar", x, series: [series[0]] };
}
