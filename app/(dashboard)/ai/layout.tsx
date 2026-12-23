import { forbidden } from "next/navigation";

import { AiSubnav, type AiTab } from "@/components/ai/ai-subnav";
import { recordDenied, requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";

export const dynamic = "force-dynamic";

/** The Copilot is open to every role from the top bar; these screens hold company-wide figures. */
export default async function AiLayout({ children }: { children: React.ReactNode }) {
  const session = await requirePagePermission("ai.copilot", "/ai");
  const { role } = session;
  const tabs: AiTab[] = [];
  if (can(role, "ai.forecast")) tabs.push("forecast");
  if (can(role, "ai.insights")) tabs.push("digests");
  if (can(role, "ai.usage")) tabs.push("usage");
  // Decided here because loading.tsx starts streaming (status 200) before the page can refuse.
  if (tabs.length === 0) {
    await recordDenied(session, "ai.forecast", "/ai");
    forbidden();
  }
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-1">
      <AiSubnav tabs={tabs} />
      {children}
    </div>
  );
}
