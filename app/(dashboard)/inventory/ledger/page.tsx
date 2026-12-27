import { forbidden } from "next/navigation";

import { LedgerWorkbench } from "@/components/inventory/ledger-workbench";
import { ListRefused } from "@/components/search/list-refused";
import type { LedgerEntryDTO } from "@/lib/catalog/dto";
import { CatalogForbiddenError, LEDGER_LIST, listLedgerEntries, listWarehouses } from "@/lib/catalog/queries";
import { ledgerFiltersSchema } from "@/lib/catalog/schemas";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import type { RawSearchParams } from "@/lib/filter-input";
import { loadList, openDefault, refusalOf, type ListResult } from "@/lib/search/page";
import { checkSearch, searchFromParams } from "@/lib/search/state";
import type { MembershipRole } from "@/types";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function pickOne(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/** Grouped by the shared engine; as a plain list from a position in the ledger, which stays quick however long it gets. */
async function loadLedger(raw: RawSearchParams, role: MembershipRole): Promise<ListResult<LedgerEntryDTO>> {
  if (pickOne(raw.groupBy)) return loadList(LEDGER_LIST, raw, { role });
  const position = ledgerFiltersSchema.pick({ beforeSeq: true, limit: true }).safeParse({ beforeSeq: pickOne(raw.beforeSeq) || undefined, limit: pickOne(raw.limit) || undefined });
  if (!position.success) return { list: null, refused: "invalid" };
  try {
    const search = checkSearch("ledger", "main", searchFromParams("ledger", "main", raw), role);
    const rows = await listLedgerEntries({ ...raw, ...position.data });
    return { list: { listKey: "ledger", view: "main", role, search, rows, total: rows.length, page: 1, pageSize: position.data.limit, groups: null }, refused: null };
  } catch (err) {
    return { list: null, refused: refusalOf(err) };
  }
}

export default async function LedgerPage({ searchParams }: PageProps) {
  const session = await requirePagePermission("inventory.ledger", "/inventory/ledger");
  const raw = await searchParams;

  await openDefault("ledger", "main", raw, "/inventory/ledger");
  const { list, refused } = await loadLedger(raw, session.role).catch((err: unknown) => {
    if (err instanceof CatalogForbiddenError) forbidden();
    throw err;
  });
  if (refused) return <ListRefused reason={refused} href="/inventory/ledger" />;

  const [warehouses, { tenant }] = await Promise.all([listWarehouses(), getShellData()]);

  return (
    <LedgerWorkbench
      list={list}
      older={list.rows.length >= list.pageSize ? (list.rows.at(-1)?.seq ?? null) : null}
      paged={Boolean(pickOne(raw.beforeSeq))}
      warehouses={warehouses}
      canAdjust={can(session.role, "inventory.adjust")}
      timeZone={tenant.timezone ?? "UTC"}
    />
  );
}