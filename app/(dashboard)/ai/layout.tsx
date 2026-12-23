import { AiSubnav, type AiTab } from "@/components/ai/ai-subnav";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";

export const dynamic = "force-dynamic";

/** The Copilot is open to every role from the top bar; these screens hold company-wide figures. */
export default async function AiLayout({ children }: { children: React.ReactNode }) {
  const { role } = await requirePagePermission("ai.copilot", "/ai");
  const tabs: AiTab[] = [];
  if (can(role, "ai.forecast")) tabs.push("forecast");
  if (can(role, "ai.insights")) tabs.push("digests");
  if (can(role, "ai.usage")) tabs.push("usage");
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-1">
      {tabs.length > 0 ? <AiSubnav tabs={tabs} /> : null}
      {children}
    </div>
  );
}
