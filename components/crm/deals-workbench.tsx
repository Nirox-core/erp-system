"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo, useState, useTransition } from "react";

import { moveDealStageAction } from "@/app/(dashboard)/crm/actions";
import { DealDrawer } from "@/components/crm/deal-drawer";
import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { useListSearch } from "@/components/search/use-list-search";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { SearchPanel } from "@/components/ui/search-panel";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActivityDto, DealDto, QuoteListItem } from "@/lib/crm/dto";
import { DEAL_STAGES } from "@/lib/crm/schemas";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import type { ListPage } from "@/lib/search/page";
import { SHOW_ALL } from "@/lib/search/ui";
import { cn } from "@/lib/utils";

/** Column -> sort of the list. */
const SORTS = { name: "name", value: "amount", close: "expectedCloseDate", updated: "updatedAt" };
const HIDDEN_COLUMNS = ["close", "updated"];
const dealRowId = (row: DealDto) => row.id;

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
  list,
  pipeline,
  assignees,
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
  list: ListPage<DealDto>;
  /** The board; null while the table is shown. */
  pipeline: { deals: DealDto[]; stages: { stage: string; count: number; totals: { currency: string; amount: string }[] }[]; truncated: boolean } | null;
  assignees: { userId: string; name: string }[];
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
  const search = useListSearch(list);
  const { patch: push } = search;
  const tSource = useTranslations("search.value.leadSource");
  const options = useMemo(() => ({ assignee: assignees.map((p) => ({ value: p.userId, label: p.name })) }), [assignees]);
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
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

  const sourceLabel = useCallback((source: string | null) => (source && tSource.has(source as "phone") ? tSource(source as "phone") : source), [tSource]);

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
      { id: "source", header: t("colSource"), cell: ({ row }) => sourceLabel(row.original.leadSource) || "—" },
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
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.quoteNumbers.join(", ") || "—"}</span>,
      },
      { id: "close", header: t("expectedClose"), cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.expectedCloseDate ?? undefined}>{formatDate(row.original.expectedCloseDate, locale, "UTC")}</time> },
      { id: "updated", header: t("colUpdated"), cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.updatedAt}>{formatDateTime(row.original.updatedAt, locale, timeZone)}</time> },
    ],
    [locale, push, sourceLabel, t, timeZone]
  );

  const table = useListTable({ list, search, options, columns, rowId: dealRowId, sorts: SORTS, hidden: HIDDEN_COLUMNS });
  const stageMeta = new Map(pipeline?.stages.map((stage) => [stage.stage, stage]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("dealsTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("dealsSubtitle")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {/* SHOW_ALL: without it a default favourite that only groups would lead straight back to the table. */}
          <Button type="button" variant={pipeline ? "default" : "outline"} className="min-h-11 cursor-pointer" aria-pressed={!!pipeline} onClick={() => push({ view: undefined, groupBy: undefined, [SHOW_ALL]: "1" })}>
            {t("viewBoard")}
          </Button>
          <Button type="button" variant={!pipeline ? "default" : "outline"} className="min-h-11 cursor-pointer" aria-pressed={!pipeline} onClick={() => push({ view: "table" })}>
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
      {pipeline?.truncated ? <p className="text-sm text-muted-foreground">{t("truncatedDeals")}</p> : null}
      <SearchPanel search={search} options={options} label={t("search")} />

      {pipeline ? (
        // relative: keeps the cards' screen-reader labels inside this scroller instead of widening the page.
        <div className="relative flex gap-3 overflow-x-auto pb-2">
          {DEAL_STAGES.map((stage) => {
            const meta = stageMeta.get(stage);
            const cards = pipeline.deals.filter((deal) => deal.stage === stage);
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
                      {deal.leadSource ? <p className="text-xs text-muted-foreground">{sourceLabel(deal.leadSource)}</p> : null}
                      {deal.quoteNumbers.length > 0 ? (
                        <p className="font-mono text-xs tabular-nums">{deal.quoteNumbers.join(", ")}</p>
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
          <ColumnsMenu table={table.table} />
          <ListTable state={table} empty={t("noDeals")} />
          <ListPager list={list} search={search} />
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
