import { StoresWorkbench } from "@/components/integrations/stores-workbench";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listManualStores } from "@/lib/marketplace/store-queries";

export const dynamic = "force-dynamic";

export default async function IntegrationsStoresPage() {
  const session = await requirePagePermission("channels.view", "/integrations/stores");
  return <StoresWorkbench stores={await listManualStores()} canManage={can(session.role, "listings.manage")} />;
}
