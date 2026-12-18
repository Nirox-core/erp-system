import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CrmDirectory } from "@/components/crm/crm-directory";
import { buildDirectory, type DirectoryKind, type DirectoryTag } from "@/components/crm/directory-model";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getCustomer360, listAssignees, listLeads, listOpenFollowUps, listPriceLists } from "@/lib/crm/queries";
import { OrdersForbiddenError, listB2bAccounts, listOrders } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;
const KINDS = ["lead", "b2b", "walk_in", "direct"] as const;
const TAGS = ["vip", "wholesale_tier_a", "inactive_45"] as const;

const filtersSchema = z.object({
  q: z.string().trim().max(200).optional(),
  segment: z.enum(KINDS).optional(),
  tag: z.enum(TAGS).optional(),
  assignee: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  lead: z.string().uuid().optional(),
  account: z.string().uuid().optional(),
  party: z.string().trim().min(1).max(220).optional(),
  new: z.literal("1").optional(),
});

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
    filters = filtersSchema.parse({
      q: optional(raw.q),
      segment: optional(raw.segment),
      tag: optional(raw.tag),
      assignee: optional(raw.assignee),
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
  let leads;
  try {
    leads = await listLeads({
      q: filters.q,
      assignedUserId: filters.assignee,
      page: 1,
      pageSize: 100,
    });
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const [accounts, orders, followUps, assignees, priceLists, shell] = await Promise.all([
    listB2bAccounts(filters.q).catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return [];
      throw err;
    }),
    listOrders({ q: filters.q, page: 1, pageSize: 100 }).catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return { rows: [], total: 0, page: 1, pageSize: 100 };
      throw err;
    }),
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
  const assigneeNames = Object.fromEntries(assignees.map((person) => [person.userId, person.name]));
  const built = buildDirectory({
    leads: leads.rows,
    accounts,
    orders: orders.rows,
    assigneeNames,
    nowMs,
    assignee: filters.assignee,
    segment: filters.segment as DirectoryKind | undefined,
    tag: filters.tag as DirectoryTag | undefined,
  });
  const start = (filters.page - 1) * filters.pageSize;
  const pageRows = built.rows.slice(start, start + filters.pageSize);
  const party = filters.party ? built.parties.find((item) => item.id === filters.party) ?? null : null;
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
      rows={pageRows}
      total={built.rows.length}
      page={filters.page}
      pageSize={filters.pageSize}
      query={filters.q ?? ""}
      segment={filters.segment}
      tag={filters.tag}
      assignee={filters.assignee}
      assignees={assignees.map((person) => ({ userId: person.userId, name: person.name }))}
      truncated={leads.total > leads.rows.length || accounts.length >= 500 || orders.total > orders.rows.length}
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
