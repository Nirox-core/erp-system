import { notFound } from "next/navigation";

import { isPlatformAdmin } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Phase 8 hook: cross-tenant action log for super_admin only.
 * The full console (filters, impersonation timeline, tenant switcher) is not built here.
 * Reads must use platform-admin checks and must not accept tenant_id from the query string.
 */
export default async function AdminAuditLogsPage() {
  const allowed = await isPlatformAdmin();
  if (!allowed) notFound();

  return (
    <main className="mx-auto max-w-3xl p-8">
      <h1 className="text-xl font-semibold">Cross-tenant action log</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Reserved for Phase 8. Super-admin access is checked on the server before this page renders.
      </p>
    </main>
  );
}
