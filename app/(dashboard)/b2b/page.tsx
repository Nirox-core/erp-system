import { forbidden } from "next/navigation";
import { Suspense } from "react";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { B2bWorkbench } from "@/components/b2b/b2b-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { getTranslations } from "next-intl/server";
import { listB2bAccounts, listInvoices, OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function B2bPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("b2b.view", "/b2b");
  const t = await getTranslations("b2b");
  const raw = await searchParams;
  const openNew = one(raw.new) === "1";
  const accountId = openNew ? undefined : one(raw.accountId);
  const q = one(raw.q);

  let rows;
  try {
    rows = await listB2bAccounts(q);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const account = accountId ? rows.find((row) => row.id === accountId) ?? null : null;
  if (accountId && !account) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const invoices = account
    ? await listInvoices({ b2bAccountId: account.id, page: 1, pageSize: 50 }).catch((err: unknown) => {
        if (err instanceof OrdersForbiddenError) return { rows: [], total: 0, page: 1, pageSize: 50 };
        throw err;
      })
    : { rows: [], total: 0, page: 1, pageSize: 50 };

  const warehouses = can(session.role, "b2b.manage") ? await listWarehouses() : [];
  const { tenant } = await getShellData();
  const historySlot = account ? (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <EntityHistoryTab entityType="b2b_account" entityId={account.id} />
    </Suspense>
  ) : null;

  return (
    <div className="mx-auto w-full max-w-7xl">
      <B2bWorkbench
        rows={rows}
        query={q ?? ""}
        account={account}
        invoices={invoices.rows}
        today={new Date().toISOString().slice(0, 10)}
        openNew={openNew}
        warehouses={warehouses}
        canManage={can(session.role, "b2b.manage")}
        canInvoice={can(session.role, "invoices.manage")}
        baseCurrency={tenant.baseCurrency}
        historySlot={historySlot}
      />
    </div>
  );
}
