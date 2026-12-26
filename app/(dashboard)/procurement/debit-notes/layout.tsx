import { requirePagePermission } from "@/lib/auth/guards";

export const dynamic = "force-dynamic";

/** Supplier prices: Tenant Admin and Operations Manager only. Runs before the skeleton streams, so a refusal is a real HTTP 403. */
export default async function DebitNotesLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("procurement.view", "/procurement/debit-notes");
  return children;
}
