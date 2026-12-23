"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";

import { CHANNEL_LABEL_KEY } from "@/lib/notifications/client-display";
import { isNotificationChannel } from "@/lib/notifications/events";
import type { DeliveryLogDTO } from "@/lib/notifications/queries";
import { formatDateTime } from "@/lib/format";

/** The values the delivery-log CHECK constraint allows. */
const STATUS_KEYS = ["sent", "sent_sandbox", "retry", "failed", "dead", "skipped", "quota_exceeded"] as const;

export function DeliveryLogsTable({ rows }: { rows: DeliveryLogDTO[] }) {
  const t = useTranslations("alerts");
  const locale = useLocale();

  const columns = useMemo<ColumnDef<DeliveryLogDTO>[]>(
    () => [
      {
        accessorKey: "createdAt",
        header: t("deliveryTime"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xs">{formatDateTime(row.original.createdAt, locale)}</span>
        ),
      },
      {
        accessorKey: "channel",
        header: t("deliveryChannel"),
        cell: ({ row }) => (
          <span className="text-sm">
            {isNotificationChannel(row.original.channel) ? t(CHANNEL_LABEL_KEY[row.original.channel]) : row.original.channel}
          </span>
        ),
      },
      {
        accessorKey: "status",
        header: t("deliveryStatusCol"),
        cell: ({ row }) => {
          const s = row.original.status;
          if (STATUS_KEYS.includes(s as (typeof STATUS_KEYS)[number])) {
            return (
              <span className="text-xs font-medium">
                {(t as (k: string) => string)(`deliveryStatuses.${s}`)}
              </span>
            );
          }
          return <span className="text-xs font-medium">{s}</span>;
        },
      },
      {
        accessorKey: "attempt",
        header: t("deliveryAttempts"),
        cell: ({ row }) => <span className="tabular-nums">{row.original.attempt ?? "—"}</span>,
      },
      {
        accessorKey: "errorCode",
        header: t("deliveryError"),
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">{row.original.errorCode ?? "—"}</span>
        ),
      },
    ],
    [locale, t]
  );

  const table = useReactTable({ data: rows, columns, getCoreRowModel: getCoreRowModel() });

  if (rows.length === 0) {
    return <p className="rounded-lg border px-4 py-8 text-center text-sm text-muted-foreground">{t("deliveryEmpty")}</p>;
  }

  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full min-w-[720px] text-sm">
        <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
          {table.getHeaderGroups().map((hg) => (
            <tr key={hg.id}>
              {hg.headers.map((h) => (
                <th key={h.id} className="px-3 py-2 font-medium">
                  {flexRender(h.column.columnDef.header, h.getContext())}
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.id} className="border-b last:border-0">
              {row.getVisibleCells().map((cell) => (
                <td key={cell.id} className="px-3 py-2 align-top">
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="sr-only" aria-live="polite">
        {rows.length}
      </p>
    </div>
  );
}