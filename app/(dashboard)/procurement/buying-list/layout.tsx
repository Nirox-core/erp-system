import { requirePagePermission } from "@/lib/auth/guards";

/** Checked above the loading skeleton, so a refused visitor gets a real 403 and not a streamed 200. */
export default async function BuyingListLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("procurement.buying_list", "/procurement/buying-list");
  return children;
}
