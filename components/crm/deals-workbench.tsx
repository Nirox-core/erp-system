"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { moveDealStageAction } from "@/app/(dashboard)/crm/actions";
import { DealDrawer } from "@/components/crm/deal-drawer";
import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActivityDto, DealDto, QuoteListItem } from "@/lib/crm/dto";
import { DEAL_STAGES } from "@/lib/crm/schemas";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";

function stageLabel(t: ReturnType<typeof useTranslations<"crm">>, stage: string): string {
  switch (stage) {
    case "qualification":
      return t("stageQualification");
    case "proposal":
      return t("stageProposal");
    case "negotiation":
      return t("stageNegotiation");
    case "won":
      return t("stageWon");
    case "lost":
      return t("stageLost");
    default:
      return stage;
  }
}

function outlookLabel(t: ReturnType<typeof useTranslations<"crm">>, stage: string): string {
  switch (stage) {
    case "qualification":
      return t("outlookQualification");
    case "proposal":
      return t("outlookProposal");
    case "negotiation":
      return t("outlookNegotiation");
    case "won":
      return t("outlookWon");
    case "lost":
      return t("outlookLost");
    default:
      return "—";
  }
}

export function DealsWorkbench({
  deals,
  stages,
  truncated,
  view,
  query,
  assignee,
  assignees,
  sourceByLead,
  quotesByDeal,
  openDeal,
  linkedQuotes,
  activities,
  leads,
  accounts,
  canManage,
  canAssign,
  timeZone,
  openNew,
  historySlot,
}: {
  deals: DealDto[];
  stages: { stage: string; count: number; totals: { currency: string; amount: string }[] }[];
  truncated: boolean;
  view: "board" | "table";
  query: string;
  assignee?: string;
  assignees: { userId: string; name: string }[];
  sourceByLead: Record<string, string | null>;
  quotesByDeal: Record<string, string[]>;
  openDeal: DealDto | null;
  linkedQuotes: QuoteListItem[];
  activities: ActivityDto[];
  leads: { id: string; title: string }[];
  accounts: { id: string; name: string }[];
  canManage: boolean;
  canAssign: boolean;
  timeZone: string;
  openNew: boolean;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("crm");
  const locale = useLocale();
  const router = useRouter();
  const push = useQueryPatch("/crm/deals");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [page, setPage] = useState(1);
  const pageSize = 25;
  // Filtering can shrink the list under the current page.
  const currentPage = Math.min(page, Math.max(1, Math.ceil(deals.length / pageSize)));
  const pageRows = deals.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const [lostDealId, setLostDealId] = useState<string | null>(null);

  function move(deal: DealDto, stage: string) {
    if (stage === deal.stage) return;
    if (stage === "lost") {
      setLostDealId(deal.id);
      push({ deal: deal.id, new: undefined });
      return;
    }
    startTransition(async () => {
      const result = await moveDealStageAction({
        id: deal.id,
        expectedUpdatedAt: deal.updatedAt,
        stage: stage as (typeof DEAL_STAGES)[number],
        lostReason: null,
      });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
        // A stale card is why most moves fail: reload it.
        router.refresh();
        return;
      }
      setError(null);
      router.refresh();
    });
  }

  const columns = useMemo<ColumnDef<DealDto>[]>(
    () => [
      {
        id: "name",
        header: t("colDeal"),
        enableHiding: false,
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={() => push({ deal: row.original.id, new: undefined })}>
            {row.original.name}
          </button>
        ),
      },
      { id: "stage", header: t("colStage"), cell: ({ row }) => stageLabel(t, row.original.stage) },
      { id: "source", header: t("colSource"), cell: ({ row }) => (row.original.leadId ? sourceByLead[row.original.leadId] || "—" : "—") },
      {
        id: "value",
        header: t("colValue"),
        cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.amount, row.original.currency, locale)}</span>,
      },
      {
        id: "outlook",
        header: t("colOutlook"),
        cell: ({ row }) => (
          <span className="tabular-nums" title={t("outlookHint")}>
            {outlookLabel(t, row.original.stage)}
          </span>
        ),
      },
      { id: "assignee", header: t("colAssignee"), cell: ({ row }) => row.original.assigneeName ?? "—" },
      {
        id: "quotes",
        header: t("colQuotes"),
        cell: ({ row }) => <span className="font-mono tabular-nums">{(quotesByDeal[row.original.id] ?? []).join(", ") || "—"}</span>,
      },
    ],
    [locale, push, quotesByDeal, sourceByLead, t]
  );

  const table = useReactTable({
    data: pageRows,
    columns,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  const stageMeta = new Map(stages.map((stage) => [stage.stage, stage]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("dealsTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("dealsSubtitle")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant={view === "board" ? "default" : "outline"} className="min-h-11 cursor-pointer" aria-pressed={view === "board"} onClick={() => push({ view: undefined })}>
            {t("viewBoard")}
          </Button>
          <Button type="button" variant={view === "table" ? "default" : "outline"} className="min-h-11 cursor-pointer" aria-pressed={view === "table"} onClick={() => push({ view: "table" })}>
            {t("viewTable")}
          </Button>
          {canManage ? (
            <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1", deal: undefined })}>
              {t("createDeal")}
            </Button>
          ) : null}
        </div>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {truncated ? <p className="text-sm text-muted-foreground">{t("truncatedDeals")}</p> : null}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const fd = new FormData(event.currentTarget);
          push({ q: String(fd.get("q") ?? ""), assignee: String(fd.get("assignee") ?? "") });
        }}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="deal-q">{t("search")}</Label>
          <Input id="deal-q" name="q" defaultValue={query} className="min-h-11" />
        </div>
        {assignees.length > 0 ? (
          <div className="space-y-1.5">
            <Label htmlFor="deal-assignee">{t("assignee")}</Label>
            <NativeSelect id="deal-assignee" name="assignee" className="min-h-11" defaultValue={assignee ?? ""}>
              <option value="">{t("assigneeAll")}</option>
              {assignees.map((person) => (
                <option key={person.userId} value={person.userId}>
                  {person.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <Button type="submit" className="min-h-11 cursor-pointer">
          {t("search")}
        </Button>
        {view === "table" ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer">
                {t("columns")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {table
                .getAllColumns()
                .filter((column) => column.getCanHide())
                .map((column) => (
                  <DropdownMenuItem key={column.id} onSelect={(event) => { event.preventDefault(); column.toggleVisibility(); }}>
                    {String(column.columnDef.header)}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </form>

      {view === "board" ? (
        // relative: keeps the cards' screen-reader labels inside this scroller instead of widening the page.
        <div className="relative flex gap-3 overflow-x-auto pb-2">
          {DEAL_STAGES.map((stage) => {
            const meta = stageMeta.get(stage);
            const cards = deals.filter((deal) => deal.stage === stage);
            return (
              <section key={stage} className="w-72 shrink-0 rounded-md border bg-muted/40 p-2" aria-label={stageLabel(t, stage)}>
                <header className="mb-2 space-y-1 px-1">
                  <h2 className="text-sm font-medium">{stageLabel(t, stage)}</h2>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {meta?.count ?? cards.length}
                    {meta?.totals.map((total) => ` · ${formatMoney(total.amount, total.currency, locale)}`).join("")}
                  </p>
                </header>
                <ul className="space-y-2">
                  {cards.map((deal) => (
                    <li key={deal.id} className={cn("rounded-md border bg-background p-3", pending && "opacity-70")}>
                      <button type="button" className="min-h-11 w-full cursor-pointer text-left font-medium hover:underline" onClick={() => push({ deal: deal.id, new: undefined })}>
                        {deal.name}
                      </button>
                      <p className="text-sm tabular-nums">{formatMoney(deal.amount, deal.currency, locale)}</p>
                      <p className="text-xs text-muted-foreground tabular-nums" title={t("outlookHint")}>
                        {t("colOutlook")}: {outlookLabel(t, deal.stage)}
                      </p>
                      <p className="text-xs text-muted-foreground">{deal.assigneeName ?? t("unassigned")}</p>
                      {deal.leadId && sourceByLead[deal.leadId] ? <p className="text-xs text-muted-foreground">{sourceByLead[deal.leadId]}</p> : null}
                      {(quotesByDeal[deal.id] ?? []).length > 0 ? (
                        <p className="font-mono text-xs tabular-nums">{quotesByDeal[deal.id]?.join(", ")}</p>
                      ) : null}
                      {canManage ? (
                        <div className="mt-2 space-y-1.5">
                          <Label htmlFor={`move-${deal.id}`} className="sr-only">
                            {t("moveStage")}
                          </Label>
                          <NativeSelect id={`move-${deal.id}`} className="min-h-11" value={deal.stage} disabled={pending} onChange={(event) => move(deal, event.target.value)}>
                            {DEAL_STAGES.map((item) => (
                              <option key={item} value={item}>
                                {stageLabel(t, item)}
                              </option>
                            ))}
                          </NativeSelect>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      ) : (
        <>
          <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {pageRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                      {t("noDeals")}
                    </TableCell>
                  </TableRow>
                ) : (
                  table.getRowModel().rows.map((row) => (
                    <TableRow key={row.id}>
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                      ))}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          <Pager
            page={currentPage}
            pageSize={pageSize}
            total={deals.length}
            previous={t("previous")}
            next={t("next")}
            summary={t("resultCount", {
              from: deals.length === 0 ? 0 : (page - 1) * pageSize + 1,
              to: Math.min(page * pageSize, deals.length),
              total: deals.length,
            })}
            onPage={setPage}
          />
        </>
      )}

      {openNew || openDeal ? (
        <DealDrawer
          key={openDeal?.id ?? "new"}
          mode={openDeal ? "edit" : "create"}
          deal={openDeal}
          leads={leads}
          accounts={accounts}
          assignees={assignees}
          quotes={linkedQuotes}
          activities={activities}
          presetStage={openDeal && openDeal.id === lostDealId ? "lost" : null}
          canManage={canManage}
          canAssign={canAssign}
          timeZone={timeZone}
          historySlot={historySlot}
          onClose={() => { setLostDealId(null); push({ deal: undefined, new: undefined }); }}
        />
      ) : null}
    </div>
  );
}
