import { forbidden } from "next/navigation";

import { ConnectionsHub } from "@/components/integrations/connections-hub";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { MarketplaceForbiddenError, getConnectorCatalog, listChannelConnections } from "@/lib/marketplace/queries";
import { getBillingOverview, getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function IntegrationsConnectionsPage() {
  const session = await requirePagePermission("channels.view", "/integrations");
  const canManage = can(session.role, "channels.manage");

  let connections;
  try {
    connections = await listChannelConnections();
  } catch (err) {
    if (err instanceof MarketplaceForbiddenError) forbidden();
    throw err;
  }

  const catalog = getConnectorCatalog();
  const warehouses = await listWarehouses().then((rows) => rows.map((w) => ({ id: w.id, code: w.code, name: w.name })));

  let channelUsage: { used: number; limit: number | null } | null = null;
  if (canManage) {
    try {
      const billing = await getBillingOverview();
      const ch = billing.usage.find((u) => u.key === "channels");
      if (ch) channelUsage = { used: ch.used, limit: ch.limit };
    } catch (err) {
      console.error("[integrations] billing usage read failed", err);
      channelUsage = { used: connections.length, limit: null };
    }
  }

  const shell = await getShellData();

  return (
    <ConnectionsHub
      connections={connections}
      catalog={catalog}
      warehouses={warehouses}
      channelUsage={channelUsage}
      countryCode={shell.tenant.countryCode}
      canManage={canManage}
      sandboxWorkspace={shell.tenant.sandboxMode}
      nowMs={Date.now()}
    />
  );
}