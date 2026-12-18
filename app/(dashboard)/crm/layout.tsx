import { CrmSubnav } from "@/components/crm/crm-subnav";
import { requirePagePermission } from "@/lib/auth/guards";

export default async function CrmLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("crm.view", "/crm");
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
      <CrmSubnav />
      {children}
    </div>
  );
}
