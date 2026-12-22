import { HelpCenter } from "@/components/help/help-center";
import { getServerSessionContext } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

/** Authenticated workspace members only (layout already redirects guests). */
export default async function HelpPage() {
  const session = await getServerSessionContext();
  return <HelpCenter role={session.role ?? "viewer"} />;
}