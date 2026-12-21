import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { CouriersHub } from "@/components/logistics/couriers-hub";
import { getCourierCatalog, listCourierConnections } from "@/lib/logistics/queries";
import { copyableOrigin } from "@/lib/logistics/public-origin";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function LogisticsCouriersPage() {
  const session = await requirePagePermission("logistics.dispatch", "/logistics/couriers");
  const canManage = can(session.role, "logistics.couriers");
  const [connections, catalog, warehouses, shell] = await Promise.all([
    listCourierConnections(),
    Promise.resolve(getCourierCatalog()),
    listWarehouses().then((w) => w.map((x) => ({ id: x.id, code: x.code, name: x.name }))),
    getShellData(),
  ]);
  const publicOrigin = await copyableOrigin();
  return (
    <CouriersHub
      connections={connections}
      catalog={catalog}
      warehouses={warehouses}
      countryCode={shell.tenant.countryCode}
      canManage={canManage}
      sandboxWorkspace={shell.tenant.sandboxMode}
      publicOrigin={publicOrigin}
      nowMs={Date.now()}
    />
  );
}