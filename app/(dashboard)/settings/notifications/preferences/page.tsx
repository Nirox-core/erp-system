import { PreferencesPanel } from "@/components/notifications/preferences-panel";
import { KeepTyped } from "@/components/shell/keep-typed";
import { requirePagePermission } from "@/lib/auth/guards";
import { getMyNotificationPreferences, getMyPushSetup } from "@/lib/notifications/queries";

export const dynamic = "force-dynamic";

export default async function NotificationPreferencesPage() {
  const session = await requirePagePermission("alerts.view", "/settings/notifications/preferences");
  const [prefs, pushSetup] = await Promise.all([getMyNotificationPreferences(), getMyPushSetup()]);
  return (
    <KeepTyped version={prefs.updatedAt ?? "new"}>
      <PreferencesPanel prefs={prefs} role={session.role} pushSetup={pushSetup} />
    </KeepTyped>
  );
}