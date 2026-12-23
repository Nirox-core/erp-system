import { AdminOverview } from "@/components/admin/admin-overview";
import { getPlatformKpis, getPlatformUsage } from "@/lib/platform/queries";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const [kpis, usage] = await Promise.all([getPlatformKpis(), getPlatformUsage({ pageSize: 25 })]);
  return <AdminOverview kpis={kpis} usage={usage} />;
}