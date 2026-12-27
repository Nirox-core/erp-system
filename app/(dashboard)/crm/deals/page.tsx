import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { DealsWorkbench } from "@/components/crm/deals-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { DEAL_LIST, getDeal, getDealPipeline, listAssignees, listDealActivities, listLeads, listQuotations } from "@/lib/crm/queries";
import { OrdersForbiddenError, listB2bAccounts } from "@/lib/orders/queries";
import type { DealDto } from "@/lib/crm/dto";
import type { RawSearchParams } from "@/lib/filter-input";
import { loadList, openDefault, refusalOf, type ListResult } from "@/lib/search/page";
import { checkSearch, searchFromParams, toSearchInput } from "@/lib/search/state";
import type { MembershipRole } from "@/types";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

type Pipeline = Awaited<ReturnType<typeof getDealPipeline>>;

/** The board draws the pipeline (open and recently closed deals); the table pages through all of them. A grouped search needs the table. */
async function loadDeals(raw: RawSearchParams, role: MembershipRole): Promise<{ result: ListResult<DealDto>; pipeline: Pipeline | null }> {
  if (optional(raw.view) === "table" || optional(raw.groupBy)) return { result: await loadList(DEAL_LIST, raw, { role }), pipeline: null };
  let search;
  try {
    search = checkSearch("crm", "deals", searchFromParams("crm", "deals", raw), role);
  } catch (err) {
    return { result: { list: null, refused: refusalOf(err) }, pipeline: null };
  }
  const pipeline = await getDealPipeline(toSearchInput(search));
  return { result: { list: { listKey: "crm", view: "deals", role, search, rows: pipeline.deals, total: pipeline.deals.length, page: 1, pageSize: 25, groups: null }, refused: null }, pipeline };
}

export default async function DealsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("crm.view", "/crm/deals");
  const t = await getTranslations("crm");
  const raw = await searchParams;
  const dealId = optional(raw.deal);
  const openNew = optional(raw.new) === "1";
  if (dealId && !z.guid().safeParse(dealId).success) return <Alert variant="destructive">{t("notFound")}</Alert>;
  await openDefault("crm", "deals", raw, "/crm/deals");
  const { result, pipeline } = await loadDeals(raw, session.role).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  if (result.refused) return <ListRefused reason={result.refused} href="/crm/deals" />;
  const openDeal = dealId ? await getDeal(dealId) : null;
  if (dealId && !openDeal) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const canAssign = can(session.role, "crm.assign");
  const [leads, accounts, linked, assignees, activities, shell] = await Promise.all([
    listLeads({ page: 1, pageSize: 100 }),
    listB2bAccounts().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return [];
      throw err;
    }),
    dealId ? listQuotations({ dealId, page: 1, pageSize: 25 }) : Promise.resolve({ rows: [], total: 0, page: 1, pageSize: 25 }),
    canAssign
      ? listAssignees().catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    dealId ? listDealActivities(dealId) : Promise.resolve([]),
    getShellData(),
  ]);

  const leadOptions = leads.rows.map((lead) => ({ id: lead.id, title: lead.title }));
  if (openDeal?.leadId && !leadOptions.some((lead) => lead.id === openDeal.leadId)) {
    leadOptions.push({ id: openDeal.leadId, title: openDeal.leadTitle ?? openDeal.leadId });
  }
  const accountOptions = accounts.map((account) => ({ id: account.id, name: account.name }));
  if (openDeal?.b2bAccountId && !accountOptions.some((account) => account.id === openDeal.b2bAccountId)) {
    accountOptions.push({ id: openDeal.b2bAccountId, name: openDeal.b2bAccountName ?? openDeal.b2bAccountId });
  }

  const history = openDeal ? (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <EntityHistoryTab entityType="crm_deal" entityId={openDeal.id} />
    </Suspense>
  ) : null;

  return (
    <DealsWorkbench
      list={result.list}
      pipeline={pipeline}
      assignees={assignees.map((person) => ({ userId: person.userId, name: person.name }))}
      openDeal={openNew ? null : openDeal}
      linkedQuotes={linked.rows}
      activities={activities}
      leads={leadOptions}
      accounts={accountOptions}
      canManage={can(session.role, "crm.manage")}
      canAssign={canAssign}
      timeZone={shell.tenant.timezone ?? "UTC"}
      openNew={openNew}
      historySlot={history}
    />
  );
}
