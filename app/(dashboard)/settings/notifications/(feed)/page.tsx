import { NotificationFeedPanel } from "@/components/notifications/notification-feed-panel";
import { SandboxSimulatorPanel } from "@/components/notifications/sandbox-simulator-panel";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getNotificationFeed } from "@/lib/notifications/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function NotificationsFeedPage() {
  const session = await requirePagePermission("alerts.view", "/settings/notifications");
  const [feed, shell] = await Promise.all([getNotificationFeed({ limit: 50 }), getShellData()]);
  const showSandbox = shell.tenant.sandboxMode && can(session.role, "alerts.sandbox");

  return (
    <div className="space-y-6">
      <NotificationFeedPanel
        initialItems={feed.items}
        initialUnread={feed.unreadCount}
        latestSeq={feed.latestSeq}
        nowMs={Date.now()}
      />
      {showSandbox ? <SandboxSimulatorPanel /> : null}
    </div>
  );
}