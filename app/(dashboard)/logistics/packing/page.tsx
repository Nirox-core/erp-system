import { PackingStation } from "@/components/logistics/packing-station";
import { requirePagePermission } from "@/lib/auth/guards";
import { getOrderPackingDetail } from "@/lib/logistics/pick-lists";

export const dynamic = "force-dynamic";

/** `?order=` takes what the scan field takes: an id, an order number, a store's or a marketplace's number. */
export default async function PackingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePagePermission("orders.fulfil", "/logistics/packing");
  const raw = (await searchParams).order;
  const code = ((Array.isArray(raw) ? raw[0] : raw) ?? "").trim().slice(0, 120);
  const found = code ? await getOrderPackingDetail(code) : null;
  return <PackingStation initialCode={code} initial={found} />;
}
