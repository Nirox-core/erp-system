import { PackingQueue } from "@/components/logistics/packing-queue";
import { PackingStation } from "@/components/logistics/packing-station";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listPackingQueue } from "@/lib/logistics/packing-queue";
import { getOrderPackingDetail } from "@/lib/logistics/pick-lists";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

/** `?order=` takes what the scan field takes: an id, an order number, a store's or a marketplace's number. */
export default async function PackingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requirePagePermission("orders.fulfil", "/logistics/packing");
  const params = await searchParams;
  const raw = params.order;
  const code = ((Array.isArray(raw) ? raw[0] : raw) ?? "").trim().slice(0, 120);
  const found = code ? await getOrderPackingDetail(code) : null;
  if (code) return <PackingStation initialCode={code} initial={found} />;
  const qRaw = params.q;
  const q = ((Array.isArray(qRaw) ? qRaw[0] : qRaw) ?? "").trim().slice(0, 80);
  const pageRaw = params.page;
  const pageNum = Number((Array.isArray(pageRaw) ? pageRaw[0] : pageRaw) ?? "1");
  const canDispatch = can(session.role, "logistics.dispatch");
  const [queue, shell] = await Promise.all([
    canDispatch ? listPackingQueue({ q, page: pageNum }) : Promise.resolve({ items: [], total: 0, page: 1, pageSize: 50, q }),
    getShellData(),
  ]);
  return (
    <div className="space-y-8">
      {canDispatch ? <PackingQueue queue={queue} nowMs={Date.now()} timeZone={shell.tenant.timezone ?? "UTC"} /> : null}
      <PackingStation initialCode="" initial={null} heading="h2" />
    </div>
  );
}
