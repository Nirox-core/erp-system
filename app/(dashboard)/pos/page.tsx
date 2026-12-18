import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listWarehouses } from "@/lib/catalog/queries";
import { listPosRegisters } from "@/lib/orders/queries";

import { PosScreen } from "@/components/pos/pos-screen";

export const dynamic = "force-dynamic";

export default async function PosPage() {
  const session = await requirePagePermission("pos.sell", "/pos");
  const [registers, warehouses] = await Promise.all([listPosRegisters(), listWarehouses()]);
  return (
    <div className="mx-auto w-full max-w-6xl">
      <PosScreen
        registers={registers}
        warehouses={warehouses}
        canOverridePrice={can(session.role, "pos.override_price")}
        canRegisters={can(session.role, "pos.registers")}
      />
    </div>
  );
}
