import { notFound } from "next/navigation";

import { StockCountDetail } from "@/components/inventory/stock-count-detail";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getStockCountSession } from "@/lib/inventory/queries";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function StockCountPage({ params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  const session = await requirePagePermission("inventory.count", "/inventory/counts");
  const [count, shell] = await Promise.all([getStockCountSession(sessionId), getShellData()]);
  if (!count) notFound();
  return <StockCountDetail key={count.id} count={count} canApprove={can(session.role, "inventory.count_approve")} timeZone={shell.tenant.timezone ?? "UTC"} />;
}
