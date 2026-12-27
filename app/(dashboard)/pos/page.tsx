import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { listTaxProfileOptions, listWarehouses } from "@/lib/catalog/queries";
import { listPosRegisters } from "@/lib/orders/queries";
import { getTransportSettings } from "@/lib/tax/queries";

import { PosScreen } from "@/components/pos/pos-screen";

export const dynamic = "force-dynamic";

export default async function PosPage() {
  const session = await requirePagePermission("pos.sell", "/pos");
  const canSaveTaxOnItem = can(session.role, "catalog.manage");
  const [registers, warehouses, transport, taxProfiles] = await Promise.all([
    listPosRegisters(),
    listWarehouses(),
    getTransportSettings(),
    // The rate list is only for roles that may change a line's GST.
    canSaveTaxOnItem ? listTaxProfileOptions() : [],
  ]);
  return (
    <div className="mx-auto w-full max-w-6xl" data-density="touch">
      <PosScreen
        registers={registers}
        warehouses={warehouses}
        canOverridePrice={can(session.role, "pos.override_price")}
        canOverrideTax={can(session.role, "tax.override")}
        canSaveTaxOnItem={canSaveTaxOnItem}
        canSetUpTax={can(session.role, "settings.view")}
        taxCodes={taxProfiles.find((p) => p.isDefault)?.taxCodes}
        transport={transport}
        canRegisters={can(session.role, "pos.registers")}
      />
    </div>
  );
}
