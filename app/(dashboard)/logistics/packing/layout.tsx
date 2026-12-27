import { requirePagePermission } from "@/lib/auth/guards";

/** Checked above the loading skeleton, so a refused visitor gets a real 403 and not a streamed 200. */
export default async function PackingLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("orders.fulfil", "/logistics/packing");
  return <div data-density="touch">{children}</div>;
}
