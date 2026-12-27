import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { z } from "zod";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { CrmSubnav } from "@/components/crm/crm-subnav";
import { QuotationsWorkbench } from "@/components/quotations/quotations-workbench";
import { ListRefused } from "@/components/search/list-refused";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { CatalogForbiddenError, listTaxProfileOptions, listWarehouses } from "@/lib/catalog/queries";
import type { QuoteDetail } from "@/lib/crm/dto";
import { getQuotation, getQuoteSettings, listAssignees, listLeads, listPriceLists, QUOTATION_LIST } from "@/lib/crm/queries";
import { OrdersForbiddenError, listB2bAccounts } from "@/lib/orders/queries";
import { loadList, openDefault } from "@/lib/search/page";
import { getTransportSettings } from "@/lib/tax/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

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
  await openDefault("quotations", "main", raw, "/quotations");
  // On a new quotation these name what it is for, not what the list shows.
  const listed = openNew ? { ...raw, leadId: undefined, dealId: undefined } : raw;
  const { list, refused } = await loadList(QUOTATION_LIST, listed, { role: session.role }).catch((err: unknown) => {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  });
  if (refused) return <ListRefused reason={refused} href="/quotations" />;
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
        list={list}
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
