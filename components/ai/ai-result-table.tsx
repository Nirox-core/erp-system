"use client";

import { useLocale, useTranslations } from "next-intl";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { columnLabel, roundDecimal, type AiCell, type AiColumnType, type AiResult } from "@/lib/ai/result";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

export function AiResultTable({ result, caption }: { result: AiResult; caption: string }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const show = (cell: AiCell, type: AiColumnType) => {
    if (cell === null) return "—";
    if (typeof cell === "boolean") return cell ? t("yes") : t("no");
    if (type === "number") return formatNumber(roundDecimal(String(cell), 2), locale);
    return type === "date" ? String(cell).slice(0, 10) : String(cell);
  };
  return (
    <div className="space-y-1.5">
      {/* Focusable so keyboard users can scroll a wide or long result. */}
      <div className="max-h-72 overflow-auto [&>div]:overflow-visible rounded-md border focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" tabIndex={0} role="region" aria-label={caption}>
        <Table className="text-xs">
          <TableHeader>
            <TableRow>
              {result.columns.map((c, i) => (
                <TableHead key={`${c.name}-${i}`} className={cn("h-9 whitespace-nowrap px-3 capitalize", c.type === "number" && "text-right")}>
                  {columnLabel(c.name)}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {result.rows.map((row, r) => (
              <TableRow key={r}>
                {row.map((cell, i) => {
                  const type = result.columns[i]?.type ?? "text";
                  return (
                    <TableCell key={i} className={cn("max-w-56 truncate whitespace-nowrap px-3 py-2 tabular-nums", type === "number" && "text-right")} title={type === "text" && cell !== null ? String(cell) : undefined}>
                      {show(cell, type)}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <p className="text-xs tabular-nums text-muted-foreground">{t("copilot.rowCount", { count: result.rows.length, more: result.truncated ? "yes" : "no" })}</p>
    </div>
  );
}
