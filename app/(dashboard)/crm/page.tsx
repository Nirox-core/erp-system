import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CrmDirectory, type CrmList, type CrmTab } from "@/components/crm/crm-directory";
import { buildDirectory, type DirectoryTag, type PartySnapshot } from "@/components/crm/directory-model";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getCustomer360, LEAD_LIST, listAssignees, listLeads, listOpenFollowUps, listPriceLists } from "@/lib/crm/queries";
import { CUSTOMER_LIST, OrdersForbiddenError, listB2bAccounts, listOrders } from "@/lib/orders/queries";
import { loadList, openDefault } from "@/lib/search/page";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;
/** walk_in and direct are the two halves of the third tab. */
const SEGMENTS = ["lead", "b2b", "party", "walk_in", "direct"] as const;
const TAGS = ["vip", "wholesale_tier_a", "inactive_45"] as const;

/** What the page itself reads; the filters of the two lists are checked by lib/search. */
const pageSchema = z.object({
  q: z.string().trim().max(200).optional(),
  segment: z.enum(SEGMENTS).optional(),
  tag: z.enum(TAGS).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25),
  lead: z.guid().optional(),
  account: z.guid().optional(),
  party: z.string().trim().min(1).max(220).optional(),
  new: z.literal("1").optional(),
});

/** Buyers of the latest 100 orders whose name is on no lead and no wholesale account. */
async function loadParties(q: string | undefined, tag: DirectoryTag | undefined, kind: PartySnapshot["kind"] | null) {
  const orNone = <T,>(none: T) => (err: unknown): T => {
    if (err instanceof OrdersForbiddenError) return none;
    throw err;
  };
  const [leads, accounts, orders] = await Promise.all([
    listLeads({ q, page: 1, pageSize: 100 }),
    listB2bAccounts(q).catch(orNone([])),
    listOrders({ q, page: 1, pageSize: 100 }).catch(orNone({ rows: [], total: 0, page: 1, pageSize: 100 })),
  ]);
  const built = buildDirectory({ leads: leads.rows, accounts, orders: orders.rows, assigneeNames: {}, nowMs: Date.now(), tag });
  return {
    parties: built.parties,
    rows: built.rows.filter((row) => (kind ? row.kind === kind : row.kind === "walk_in" || row.kind === "direct")),
    truncated: leads.total > leads.rows.length || accounts.length >= 500 || orders.total > orders.rows.length,
  };
}

export default async function CrmPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("crm.view", "/crm");
  const t = await getTranslations("crm");
  const raw = await searchParams;
  let filters;
  try {
    filters = pageSchema.parse({
      q: optional(raw.q),
      segment: optional(raw.segment),
      tag: optional(raw.tag),
      page: optional(raw.page),
      pageSize: optional(raw.pageSize),
      lead: optional(raw.lead),
      account: optional(raw.account),
      party: optional(raw.party),
      new: optional(raw.new),
    });
  } catch {
    return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
  }

  const canAssign = can(session.role, "crm.assign");
  const canSeeAccounts = can(session.role, "b2b.view");
  const kind = filters.segment === "walk_in" || filters.segment === "direct" ? filters.segment : null;
  let tab: CrmTab =
    filters.segment === "b2b" ? "b2b" : kind || filters.segment === "party" || (!filters.segment && filters.party) ? "party"
    // Only wholesale accounts have this tag; the link is older than the tabs.
    : !filters.segment && filters.tag === "wholesale_tier_a" ? "b2b" : "lead";
  if (tab === "b2b" && !canSeeAccounts) forbidden();
  if (tab !== "party") await openDefault("crm", tab === "b2b" ? "customers" : "leads", { ...raw, segment: tab }, "/crm");

  // Of the tab that is not open only the number of matches of the text is shown.
  const counted = { q: filters.q };
  const options = { role: session.role };
  const [leadList, accountList, found] = await Promise.all([
    loadList(LEAD_LIST, tab === "lead" ? raw : counted, options),
    canSeeAccounts ? loadList(CUSTOMER_LIST, tab === "b2b" ? raw : counted, options) : null,
    tab === "party" || filters.party ? loadParties(filters.q, filters.tag, kind) : null,
  ]).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  // A text searched from elsewhere (/crm?q=) opens where it is found.
  if (tab === "lead" && filters.q && Object.keys(raw).length === 1 && leadList.list?.total === 0 && accountList?.list?.total) tab = "b2b";

  let shown: CrmList;
  if (tab === "party" && found) {
    const start = (filters.page - 1) * filters.pageSize;
    shown = {
      tab,
      list: { rows: found.rows.slice(start, start + filters.pageSize), total: found.rows.length, page: filters.page, pageSize: filters.pageSize, kind, query: filters.q ?? "", truncated: found.truncated },
    };
  } else if (tab === "b2b" && accountList) {
    if (accountList.refused) return <ListRefused reason={accountList.refused} href="/crm?segment=b2b" />;
    shown = { tab, list: accountList.list };
  } else {
    if (leadList.refused) return <ListRefused reason={leadList.refused} href="/crm?segment=lead" />;
    shown = { tab: "lead", list: leadList.list };
  }

  const [followUps, assignees, priceLists, shell] = await Promise.all([
    listOpenFollowUps(),
    canAssign
      ? listAssignees().catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    listPriceLists().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return { lists: [], featureEnabled: false };
      throw err;
    }),
    getShellData(),
  ]);

  const nowMs = Date.now();
  const party = filters.party ? found?.parties.find((item) => item.id === filters.party) ?? null : null;
  if (filters.party && !party) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const profile =
    !filters.new && !party && (filters.lead || filters.account)
      ? await getCustomer360(filters.lead ? { leadId: filters.lead } : { b2bAccountId: filters.account })
      : null;
  if ((filters.lead || filters.account) && !filters.new && !profile) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const history = (
    <>
      {profile?.lead ? (
        <Suspense fallback={<Skeleton className="h-16 w-full" />}>
          <EntityHistoryTab entityType="crm_lead" entityId={profile.lead.id} />
        </Suspense>
      ) : null}
      {profile?.account ? (
        <Suspense fallback={<Skeleton className="h-16 w-full" />}>
          <EntityHistoryTab entityType="b2b_account" entityId={profile.account.id} />
        </Suspense>
      ) : null}
    </>
  );

  return (
    <CrmDirectory
      canAssign={canAssign}
      shown={shown}
      tabs={[
        { id: "lead", count: leadList.list?.total ?? null },
        ...(canSeeAccounts ? [{ id: "b2b" as const, count: accountList?.list?.total ?? null }] : []),
        { id: "party", count: null },
      ]}
      query={shown.tab === "party" ? shown.list.query : (shown.list.search.q ?? "")}
      baseCurrency={shell.tenant.baseCurrency}
      assignees={assignees.map((person) => ({ userId: person.userId, name: person.name }))}
      followUps={followUps}
      profile={profile}
      party={party}
      openNew={filters.new === "1"}
      priceLists={priceLists.lists.map((list) => ({ id: list.id, name: list.name, currency: list.currency }))}
      canManage={can(session.role, "crm.manage")}
      nowMs={nowMs}
      timeZone={shell.tenant.timezone ?? "UTC"}
      historySlot={history}
    />
  );
}
