import { PreferencesPanel } from "@/components/notifications/preferences-panel";
import { requirePagePermission } from "@/lib/auth/guards";
import { getMyNotificationPreferences, getMyPushSetup } from "@/lib/notifications/queries";

export const dynamic = "force-dynamic";

export default async function NotificationPreferencesPage() {
  const session = await requirePagePermission("alerts.view", "/settings/notifications/preferences");
  const [prefs, pushSetup] = await Promise.all([getMyNotificationPreferences(), getMyPushSetup()]);
  return <PreferencesPanel key={prefs.updatedAt ?? "new"} prefs={prefs} role={session.role} pushSetup={pushSetup} />;
}