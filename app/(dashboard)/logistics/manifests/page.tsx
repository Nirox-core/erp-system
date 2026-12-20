import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { ManifestsWorkbench } from "@/components/logistics/manifests-workbench";
import { listManifests } from "@/lib/logistics/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function LogisticsManifestsPage() {
  const session = await requirePagePermission("logistics.dispatch", "/logistics/manifests");
  const page = await listManifests({ page: 1, pageSize: 50 });
  const shell = await getShellData();
  return (
    <ManifestsWorkbench rows={page.rows} canDispatch={can(session.role, "logistics.dispatch")} timeZone={shell.tenant.timezone ?? "UTC"} />
  );
}