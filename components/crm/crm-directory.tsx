"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { Customer360Drawer } from "@/components/crm/customer-360-drawer";
import type { PartySnapshot } from "@/components/crm/directory-model";
import { AccountsTable, LeadsTable, PartiesTable, type PartyList } from "@/components/crm/directory-tables";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { Button } from "@/components/ui/button";
import type { ActivityDto, Customer360, LeadDto, PriceListDto } from "@/lib/crm/dto";
import { formatDateTime, formatNumber } from "@/lib/format";
import type { B2bAccountDto } from "@/lib/orders/dto";
import type { ListPage } from "@/lib/search/page";
import { cn } from "@/lib/utils";

export type CrmTab = "lead" | "b2b" | "party";
export type CrmList = { tab: "lead"; list: ListPage<LeadDto> } | { tab: "b2b"; list: ListPage<B2bAccountDto> } | { tab: "party"; list: PartyList };

const TAB_LABEL = { lead: "segmentLead", b2b: "segmentB2b", party: "segmentParty" } as const;

export function CrmDirectory({ shown, tabs, query, baseCurrency, assignees, followUps, profile, party, openNew, priceLists, canManage, canAssign, nowMs, timeZone, historySlot }: {
  shown: CrmList;
  /** Tabs this role may open. `count` = matches of the text being searched; null = not counted. */
  tabs: { id: CrmTab; count: number | null }[];
  query: string;
  baseCurrency: string | null;
  assignees: { userId: string; name: string }[];
  followUps: ActivityDto[];
  profile: Customer360 | null;
  party: PartySnapshot | null;
  openNew: boolean;
  priceLists: Pick<PriceListDto, "id" | "name" | "currency">[];
  canManage: boolean;
  canAssign: boolean;
  nowMs: number;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("crm");
  const locale = useLocale();
  const push = useQueryPatch("/crm");
  const drawerMode = openNew ? "create" : party ? "party" : profile ? "profile" : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1", segment: shown.tab, lead: undefined, account: undefined, party: undefined })}>
            {t("createLead")}
          </Button>
        ) : null}
      </div>

      {followUps.length > 0 ? (
        <section className="rounded-md border p-3" aria-label={t("followUps")}>
          <h2 className="text-sm font-medium">{t("followUps")}</h2>
          <ul className="mt-2 space-y-1 text-sm">
            {followUps.slice(0, 5).map((item) => (
              <li key={item.id} className="flex flex-wrap justify-between gap-2">
                <span>{item.subject || item.notes}</span>
                <time className="tabular-nums text-muted-foreground" dateTime={item.dueAt ?? undefined}>{formatDateTime(item.dueAt, locale, timeZone)}</time>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="text-sm text-muted-foreground">{t("followUpEmpty")}</p>
      )}

      <nav aria-label={t("sectionsLabel")} className="flex gap-1 overflow-x-auto border-b">
        {tabs.map(({ id, count }) => (
          <Link
            key={id}
            href={`/crm?${new URLSearchParams({ segment: id, ...(query ? { q: query } : {}) })}`}
            prefetch={false}
            aria-current={shown.tab === id ? "page" : undefined}
            className={cn(
              "-mb-px inline-flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              shown.tab === id ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {t(TAB_LABEL[id])}
            {count !== null ? <span className="rounded-full bg-muted px-2 text-xs tabular-nums text-muted-foreground">{formatNumber(count, locale)}</span> : null}
          </Link>
        ))}
      </nav>

      {shown.tab === "lead" ? <LeadsTable list={shown.list} assignees={assignees} nowMs={nowMs} timeZone={timeZone} /> : null}
      {shown.tab === "b2b" ? <AccountsTable list={shown.list} assignees={assignees} nowMs={nowMs} timeZone={timeZone} baseCurrency={baseCurrency} /> : null}
      {shown.tab === "party" ? <PartiesTable list={shown.list} timeZone={timeZone} /> : null}

      {drawerMode ? (
        <Customer360Drawer
          key={profile?.lead?.id ?? profile?.account?.id ?? party?.id ?? "new"}
          mode={drawerMode}
          profile={drawerMode === "profile" ? profile : null}
          party={drawerMode === "party" ? party : null}
          priceLists={priceLists}
          canManage={canManage}
          nowMs={nowMs}
          timeZone={timeZone}
          historySlot={historySlot}
          assignees={assignees}
          canAssign={canAssign}
          onClose={() => push({ segment: shown.tab === "party" ? (shown.list.kind ?? "party") : shown.tab, lead: undefined, account: undefined, party: undefined, new: undefined })}
        />
      ) : null}
    </div>
  );
}
