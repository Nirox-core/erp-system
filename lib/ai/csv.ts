import { csvCell } from "../audit/csv.ts";
import type { AiResult } from "./result.ts";

/** Copilot rows as CSV. Text is formula-guarded; plain numbers (also negative) stay numbers. */
export function aiResultCsv(result: AiResult): string {
  const line = (cells: string[]) => cells.join(",");
  const lines = [line(result.columns.map((c) => csvCell(c.name)))];
  for (const row of result.rows) {
    lines.push(line(row.map((cell, i) => {
      const text = cell === null ? "" : String(cell);
      return result.columns[i]?.type === "number" && /^-?\d+(\.\d+)?$/.test(text) ? text : csvCell(text);
    })));
  }
  return `${lines.join("\r\n")}\r\n`;
}
