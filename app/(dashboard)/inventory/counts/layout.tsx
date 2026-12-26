import { requirePagePermission } from "@/lib/auth/guards";

/** Checked above the loading skeleton, so a refused visitor gets a real 403 and not a streamed 200. */
export default async function StockCountsLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("inventory.count", "/inventory/counts");
  return children;
}
