import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CrmSubnav } from "@/components/crm/crm-subnav";
import { QuotationsWorkbench } from "@/components/quotations/quotations-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { CatalogForbiddenError, listTaxProfileOptions, listWarehouses } from "@/lib/catalog/queries";
import type { QuoteDetail } from "@/lib/crm/dto";
import { getQuotation, getQuoteSettings, listAssignees, listLeads, listPriceLists, listQuotations } from "@/lib/crm/queries";
import { OrdersForbiddenError, listB2bAccounts } from "@/lib/orders/queries";
import { QUOTE_STATUSES } from "@/lib/crm/schemas";
import { getTransportSettings } from "@/lib/tax/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

const filtersSchema = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum(QUOTE_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

function present(quote: QuoteDetail): QuoteDetail {
  return { ...quote, revisions: quote.revisions.map((rev) => ({ ...rev, snapshot: {} })) };
}

export default async function QuotationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("quotes.view", "/quotations");
  const t = await getTranslations("quotations");
  const raw = await searchParams;
  const openNew = optional(raw.new) === "1";
  const quotationId = openNew ? undefined : optional(raw.quotationId);
  if (quotationId && !z.guid().safeParse(quotationId).success) return <Alert variant="destructive">{t("notFound")}</Alert>;
  let filters;
  try {
    filters = filtersSchema.parse({
      status: optional(raw.status),
      q: optional(raw.q),
      page: optional(raw.page),
      pageSize: optional(raw.pageSize),
    });
  } catch {
    return <Alert variant="destructive">{t("invalidFilters")}</Alert>;
  }

  let list;
  try {
    list = await listQuotations(filters);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
  const quote = quotationId ? await getQuotation(quotationId) : null;
  if (quotationId && !quote) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const canAssign = can(session.role, "crm.assign");
  const [leads, accounts, priceLists, warehouses, taxProfiles, assignees, settings, shell, transport] = await Promise.all([
    listLeads({ page: 1, pageSize: 100 }),
    listB2bAccounts().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return [];
      throw err;
    }),
    listPriceLists().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return { lists: [], featureEnabled: false };
      throw err;
    }),
    listWarehouses().catch((err: unknown) => {
      if (err instanceof CatalogForbiddenError) return [];
      throw err;
    }),
    listTaxProfileOptions().catch((err: unknown) => {
      if (err instanceof CatalogForbiddenError) return [];
      throw err;
    }),
    canAssign
      ? listAssignees().catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    getQuoteSettings(),
    getShellData(),
    can(session.role, "quotes.manage") ? getTransportSettings() : null,
  ]);

  const leadId = optional(raw.leadId);
  const accountId = optional(raw.accountId);
  const dealId = optional(raw.dealId);
  const preset = {
    ...(leadId && z.guid().safeParse(leadId).success ? { leadId } : {}),
    ...(accountId && z.guid().safeParse(accountId).success ? { accountId } : {}),
    ...(dealId && z.guid().safeParse(dealId).success ? { dealId } : {}),
  };

  const history = quote ? (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <EntityHistoryTab entityType="quotation" entityId={quote.id} />
    </Suspense>
  ) : null;

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
      <CrmSubnav />
      <QuotationsWorkbench
        rows={list.rows}
        total={list.total}
        page={list.page}
        pageSize={list.pageSize}
        query={filters.q ?? ""}
        status={filters.status}
        nowMs={Date.now()}
        timeZone={shell.tenant.timezone ?? "UTC"}
        quote={quote ? present(quote) : null}
        openNew={openNew}
        preset={preset}
        leads={leads.rows.map((lead) => ({ id: lead.id, title: lead.title, companyName: lead.companyName, priceListId: lead.priceListId }))}
        accounts={accounts}
        priceLists={priceLists.lists.filter((listItem) => listItem.isActive).map((listItem) => ({ id: listItem.id, name: listItem.name, currency: listItem.currency }))}
        warehouses={warehouses}
        taxProfiles={taxProfiles.map((profile) => ({ id: profile.id, name: profile.name, isDefault: profile.isDefault, taxCodes: profile.taxCodes }))}
        assignees={assignees.map((person) => ({ userId: person.userId, name: person.name }))}
        settings={settings}
        baseCurrency={shell.tenant.baseCurrency}
        sandbox={shell.tenant.sandboxMode}
        canManage={can(session.role, "quotes.manage")}
        canApprove={can(session.role, "quotes.approve_margin")}
        canConvert={can(session.role, "quotes.convert")}
        canAssign={canAssign}
        canOverrideTax={can(session.role, "tax.override")}
        canSaveTaxOnItem={can(session.role, "catalog.manage")}
        canSetUpTax={can(session.role, "settings.view")}
        transport={transport}
        canSettings={can(session.role, "quotes.settings")}
        historySlot={history}
      />
    </div>
  );
}
