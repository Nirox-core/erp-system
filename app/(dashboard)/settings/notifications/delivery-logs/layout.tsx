import { forbidden } from "next/navigation";

import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";

export const dynamic = "force-dynamic";

/**
 * Checked here, above this segment's loading.tsx: inside the Suspense boundary the response would
 * already have streamed as HTTP 200. The page repeats the check.
 */
export default async function ManagerOnlyLayout({ children }: { children: React.ReactNode }) {
  const session = await requirePagePermission("alerts.view", "/settings/notifications/delivery-logs");
  if (!can(session.role, "alerts.delivery_logs")) forbidden();
  return children;
}
