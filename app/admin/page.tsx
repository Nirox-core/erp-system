import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { isPlatformAdmin } from "@/lib/db";

// Session-dependent: never prerender.
export const dynamic = "force-dynamic";

/** Phase 8: Super-admin control plane (`super_admin` only). Shell only until then. */
export default async function AdminPage() {
  // Server-side gate; 404 (not 403) so the route's existence is not confirmed to non-admins.
  if (!(await isPlatformAdmin())) {
    notFound();
  }
  const t = await getTranslations("admin");
  return (
    <main id="main" className="p-4 sm:p-8">
      <h1 className="text-lg font-medium">{t("title")}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t("subtitle")}</p>
    </main>
  );
}
