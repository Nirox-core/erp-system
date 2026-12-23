import { forbidden } from "next/navigation";

import { UsagePanel } from "@/components/ai/usage-panel";
import { getAiStatus, getAiUsageView } from "@/lib/ai/queries";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export default async function AiUsagePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requirePagePermission("ai.usage", "/ai/usage");
  const { days: raw } = await searchParams;
  const days = [7, 30, 90].find((d) => String(d) === raw) ?? 30;
  try {
    const [usage, status, shell] = await Promise.all([getAiUsageView(days), getAiStatus(), getShellData()]);
    return (
      <UsagePanel
        days={days}
        today={new Date().toISOString().slice(0, 10)}
        overview={usage.overview}
        issue={usage.issue}
        status={status}
        timeZone={shell.tenant.timezone}
        canManageBilling={can(session.role, "billing.manage")}
      />
    );
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
}
