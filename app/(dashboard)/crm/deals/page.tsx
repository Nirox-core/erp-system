import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { DealsWorkbench } from "@/components/crm/deals-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getDealPipeline, listAssignees, listLeads, listOpenFollowUps, listQuotations } from "@/lib/crm/queries";
import { OrdersForbiddenError, listB2bAccounts } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

function sourceLabel(t: Awaited<ReturnType<typeof getTranslations>>, source: string | null): string {
  switch (source) {
    case "whatsapp":
      return t("sourceWhatsapp");
    case "walk_in":
      return t("sourceWalkIn");
    case "phone":
      return t("sourcePhone");
    case "website":
      return t("sourceWebsite");
    case "referral":
      return t("sourceReferral");
    case "trade_show":
      return t("sourceTradeShow");
    default:
      return source ?? "";
  }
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
  if (dealId && !z.string().uuid().safeParse(dealId).success) return <Alert variant="destructive">{t("notFound")}</Alert>;
  const assignee = optional(raw.assignee);
  if (assignee && !z.string().uuid().safeParse(assignee).success) return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
  const view = optional(raw.view) === "table" ? "table" : "board";
  const q = optional(raw.q)?.slice(0, 200);

  let pipeline;
  try {
    pipeline = await getDealPipeline({ q, assignedUserId: assignee });
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
  const openDeal = dealId ? pipeline.deals.find((deal) => deal.id === dealId) ?? null : null;
  if (dealId && !openDeal) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const canAssign = can(session.role, "crm.assign");
  const [leads, accounts, sampleQuotes, linked, assignees, followUps, shell] = await Promise.all([
    listLeads({ q, page: 1, pageSize: 100 }),
    listB2bAccounts().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return [];
      throw err;
    }),
    listQuotations({ q, page: 1, pageSize: 100 }),
    dealId ? listQuotations({ dealId, page: 1, pageSize: 25 }) : Promise.resolve({ rows: [], total: 0, page: 1, pageSize: 25 }),
    canAssign
      ? listAssignees().catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    listOpenFollowUps(),
    getShellData(),
  ]);

  const sourceByLead: Record<string, string | null> = {};
  for (const lead of leads.rows) sourceByLead[lead.id] = sourceLabel(t, lead.source);
  const quotesByDeal: Record<string, string[]> = {};
  for (const quote of sampleQuotes.rows) {
    if (!quote.dealId) continue;
    const list = quotesByDeal[quote.dealId] ?? [];
    if (list.length < 3) list.push(quote.quoteNumber);
    quotesByDeal[quote.dealId] = list;
  }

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
      deals={pipeline.deals}
      stages={pipeline.stages}
      truncated={pipeline.truncated || leads.total > leads.rows.length || sampleQuotes.total > sampleQuotes.rows.length}
      view={view}
      query={q ?? ""}
      assignee={assignee}
      assignees={assignees.map((person) => ({ userId: person.userId, name: person.name }))}
      sourceByLead={sourceByLead}
      quotesByDeal={quotesByDeal}
      openDeal={openNew ? null : openDeal}
      linkedQuotes={linked.rows}
      activities={followUps.filter((item) => item.dealId === openDeal?.id)}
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
