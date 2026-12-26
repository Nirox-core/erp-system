import { requirePagePermission } from "@/lib/auth/guards";
import { SECURITY_EVENTS_PATH } from "@/lib/security/event-types";

export const dynamic = "force-dynamic";

/**
 * Checked here, above this segment's loading.tsx: inside the Suspense boundary a refusal would already have streamed as
 * HTTP 200. The query behind the page checks again.
 */
export default async function SecurityEventsLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("security.events", SECURITY_EVENTS_PATH);
  return children;
}
