import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { DeliveryLogsTable } from "@/components/notifications/delivery-logs-table";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getDeliveryLogs } from "@/lib/notifications/queries";

export const dynamic = "force-dynamic";

export default async function NotificationDeliveryLogsPage() {
  const session = await requirePagePermission("alerts.view", "/settings/notifications/delivery-logs");
  if (!can(session.role, "alerts.delivery_logs")) forbidden();

  const t = await getTranslations("alerts");
  const rows = await getDeliveryLogs({ limit: 100 });

  return (
    <section className="space-y-4" aria-labelledby="delivery-logs-title">
      <header className="space-y-1">
        <h1 id="delivery-logs-title" className="text-base font-semibold">
          {t("deliveryTitle")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("deliverySubtitle")}</p>
      </header>
      <DeliveryLogsTable rows={rows} />
    </section>
  );
}