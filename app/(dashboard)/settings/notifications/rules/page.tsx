import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AlertRulesSection } from "@/components/notifications/alert-rules-section";
import { AlertSettingsForm } from "@/components/notifications/alert-settings-form";
import { ChannelConnectorsSection } from "@/components/notifications/channel-connectors-section";
import { PaymentRemindersCard } from "@/components/notifications/payment-reminders-card";
import { SandboxSimulatorPanel } from "@/components/notifications/sandbox-simulator-panel";
import { WebhookSecretCard } from "@/components/notifications/webhook-secret-card";
import { KeepTyped } from "@/components/shell/keep-typed";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listChannelConnections } from "@/lib/marketplace/queries";
import { getAlertAdminView, getMeteredMessagingQuota } from "@/lib/notifications/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function NotificationRulesPage() {
  const session = await requirePagePermission("alerts.view", "/settings/notifications/rules");
  if (!can(session.role, "alerts.manage")) forbidden();

  const t = await getTranslations("alerts");
  const [admin, meteredQuota, shell, connections] = await Promise.all([
    getAlertAdminView(),
    getMeteredMessagingQuota(),
    getShellData(),
    listChannelConnections().catch((err: unknown) => {
      console.error("[alert-rules] channel connections unavailable", err instanceof Error ? err.name : typeof err);
      return [];
    }),
  ]);

  const webhookConnections = connections.map((c) => ({
    id: c.id,
    channel: c.channel,
    label: `${c.channel} (${c.region})`,
  }));

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("rulesPageTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("rulesPageSubtitle")}</p>
      </header>
      {/* Its own values only: turning reminders on or off must not wipe what is typed here. */}
      <KeepTyped version={JSON.stringify({ ...admin.settings, updatedAt: null, paymentRemindersEnabled: null })}>
        <AlertSettingsForm settings={admin.settings} />
      </KeepTyped>
      <PaymentRemindersCard enabled={admin.settings.paymentRemindersEnabled} updatedAt={admin.settings.updatedAt} />
      <AlertRulesSection rules={admin.rules} />
      <ChannelConnectorsSection channels={admin.channels} meteredQuota={meteredQuota ?? { used: 0, limit: null }} />
      <WebhookSecretCard connections={webhookConnections} />
      {shell.tenant.sandboxMode && can(session.role, "alerts.sandbox") ? <SandboxSimulatorPanel /> : null}
    </div>
  );
}