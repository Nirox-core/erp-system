import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";

import { EntityHistoryTab } from "@/components/audit/entity-history-tab";
import { InvoicesWorkbench } from "@/components/invoices/invoices-workbench";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { MarketplaceForbiddenError, listChannelConnections } from "@/lib/marketplace/queries";
import {
  getInvoice,
  listCashRefundRegisters,
  listCreditNoteRegister,
  listDocumentSeries,
  listExchangeRates,
  listInvoices,
  OrdersForbiddenError,
} from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";
import { z } from "zod";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function InvoicesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("invoices.view", "/invoices");
  const t = await getTranslations("invoices");
  const raw = await searchParams;
  const page = Number(one(raw.page) ?? "1");
  const pageSize = Number(one(raw.pageSize) ?? "25");
  const filters = {
    q: one(raw.q),
    status: one(raw.status),
    source: one(raw.source) === "marketplace" || one(raw.source) === "erp" ? (one(raw.source) as "erp" | "marketplace") : undefined,
    from: one(raw.from),
    to: one(raw.to),
    overdue: one(raw.overdue) === "1",
    page: Number.isFinite(page) && page > 0 ? page : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(Math.max(pageSize, 1), 100) : 25,
  };

  let list;
  let credits;
  try {
    [list, credits] = await Promise.all([
      listInvoices(filters),
      listCreditNoteRegister({ q: filters.q, page: Number(one(raw.cnPage) ?? "1") || 1, pageSize: 25 }),
    ]);
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }

  const invoiceId = one(raw.invoiceId);
  if (invoiceId && !z.guid().safeParse(invoiceId).success) {
    return <Alert variant="destructive">{t("notFound")}</Alert>;
  }
  const invoice = invoiceId ? await getInvoice(invoiceId) : null;
  if (invoiceId && !invoice) return <Alert variant="destructive">{t("notFound")}</Alert>;

  const canManage = can(session.role, "invoices.manage");
  const [series, rates, connections, shell, refundRegisters] = await Promise.all([
    canManage
      ? listDocumentSeries().catch((err: unknown) => {
          if (err instanceof OrdersForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    listExchangeRates().catch((err: unknown) => {
      if (err instanceof OrdersForbiddenError) return [];
      throw err;
    }),
    canManage
      ? listChannelConnections().catch((err: unknown) => {
          if (err instanceof MarketplaceForbiddenError) return [];
          throw err;
        })
      : Promise.resolve([]),
    getShellData(),
    canManage && invoice ? listCashRefundRegisters() : Promise.resolve([]),
  ]);

  return (
    <div className="mx-auto w-full max-w-7xl">
      <InvoicesWorkbench
        rows={list.rows}
        total={list.total}
        credits={{ rows: credits.rows, total: credits.total, page: credits.page }}
        filters={filters}
        today={new Date().toISOString().slice(0, 10)}
        invoice={invoice}
        refundRegisters={refundRegisters}
        canManage={canManage}
        canExport={can(session.role, "invoices.export")}
        canSeries={can(session.role, "invoices.series")}
        canFx={can(session.role, "fx.manage")}
        series={series}
        rates={can(session.role, "fx.manage") ? rates : []}
        connections={connections}
        sandbox={shell.tenant.sandboxMode}
        countryCode={shell.tenant.countryCode}
        canEway={can(session.role, "invoices.eway") && can(session.role, "invoices.export")}
        timeZone={shell.tenant.timezone ?? "UTC"}
        historySlot={
          invoice ? (
            <Suspense fallback={<Skeleton className="h-16 w-full" />}>
              <EntityHistoryTab entityType="invoice" entityId={invoice.id} />
            </Suspense>
          ) : null
        }
      />
    </div>
  );
}
