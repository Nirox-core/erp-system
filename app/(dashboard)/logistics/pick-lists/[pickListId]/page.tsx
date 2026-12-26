import { notFound } from "next/navigation";

import { PickListDetail } from "@/components/logistics/pick-list-detail";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getCombinedPickList } from "@/lib/logistics/pick-lists";
import { getShellData } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

export default async function PickListPage({ params }: { params: Promise<{ pickListId: string }> }) {
  const { pickListId } = await params;
  const session = await requirePagePermission("orders.fulfil", "/logistics/pick-lists");
  const [list, shell] = await Promise.all([getCombinedPickList(pickListId), getShellData()]);
  if (!list) notFound();
  return <PickListDetail key={list.id} list={list} canReallocate={can(session.role, "orders.manage")} timeZone={shell.tenant.timezone ?? "UTC"} />;
}
