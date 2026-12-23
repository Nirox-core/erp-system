import { ReconciliationSubnav } from "@/components/reconciliation/reconciliation-subnav";
import { requirePagePermission } from "@/lib/auth/guards";

export const dynamic = "force-dynamic";

export default async function ReconciliationLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("reconciliation.view", "/reconciliation");
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-1">
      <ReconciliationSubnav />
      {children}
    </div>
  );
}