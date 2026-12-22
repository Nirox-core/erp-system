import { NotificationsSubnav } from "@/components/notifications/notifications-subnav";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";

export const dynamic = "force-dynamic";

export default async function NotificationsLayout({ children }: { children: React.ReactNode }) {
  const session = await requirePagePermission("alerts.view", "/settings/notifications");
  const canManage = can(session.role, "alerts.manage");
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4">
      <NotificationsSubnav canManage={canManage} />
      {children}
    </div>
  );
}