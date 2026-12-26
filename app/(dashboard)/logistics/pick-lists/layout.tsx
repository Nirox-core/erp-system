import { requirePagePermission } from "@/lib/auth/guards";

/** Checked above the loading skeleton, so a refused visitor gets a real 403 and not a streamed 200. */
export default async function PickListsLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("orders.fulfil", "/logistics/pick-lists");
  return children;
}
