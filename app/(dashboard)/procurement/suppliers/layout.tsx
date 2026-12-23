import { requirePagePermission } from "@/lib/auth/guards";

export const dynamic = "force-dynamic";

/** Runs before the suppliers skeleton streams, so a refused role gets a real HTTP 403. */
export default async function SuppliersLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("procurement.view", "/procurement/suppliers");
  return children;
}
