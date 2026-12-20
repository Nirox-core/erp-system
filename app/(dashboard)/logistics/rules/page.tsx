import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { ShippingRulesWorkbench } from "@/components/logistics/shipping-rules-workbench";
import { listCourierConnections, listShippingRules } from "@/lib/logistics/queries";

export const dynamic = "force-dynamic";

export default async function LogisticsRulesPage() {
  const session = await requirePagePermission("logistics.dispatch", "/logistics/rules");
  const canMutate = can(session.role, "logistics.rules");
  const [rules, connections] = await Promise.all([listShippingRules(), listCourierConnections()]);
  return <ShippingRulesWorkbench rules={rules} connections={connections} canMutate={canMutate} />;
}