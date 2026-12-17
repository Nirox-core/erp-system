import { notFound } from "next/navigation";

import { isPlatformAdmin } from "@/lib/db";

// Session-dependent: never prerender.
export const dynamic = "force-dynamic";

/** Phase 8: Super-admin control plane (`super_admin` only). Shell only in Phase 1. */
export default async function AdminPage() {
  // Server-side gate; 404 (not 403) so the route's existence is not confirmed to non-admins.
  if (!(await isPlatformAdmin())) {
    notFound();
  }

  return (
    <main className="p-8">
      <h1 className="text-lg font-medium">Admin</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Phase 8. Cross-tenant action log hook: /admin/audit-logs
      </p>
    </main>
  );
}
