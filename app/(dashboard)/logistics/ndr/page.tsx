import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { NdrWorkbench } from "@/components/logistics/ndr-workbench";
import { listNdrCases } from "@/lib/logistics/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function LogisticsNdrPage() {
  const session = await requirePagePermission("logistics.dispatch", "/logistics/ndr");
  const page = await listNdrCases({ page: 1, pageSize: 50 });
  const shell = await getShellData();
  return (
    <NdrWorkbench
      rows={page.rows}
      canMutate={can(session.role, "logistics.ndr")}
      timeZone={shell.tenant.timezone ?? "UTC"}
    />
  );
}