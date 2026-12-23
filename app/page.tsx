import { redirect } from "next/navigation";

import { getServerSessionContext, noWorkspacePath } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const session = await getServerSessionContext();
  if (!session.userId) redirect("/sign-in");
  redirect(session.tenantId ? "/dashboard" : noWorkspacePath(session));
}
