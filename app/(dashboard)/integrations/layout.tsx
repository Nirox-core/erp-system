import { IntegrationsSubnav } from "@/components/integrations/integrations-subnav";
import { requirePagePermission } from "@/lib/auth/guards";

export const dynamic = "force-dynamic";

export default async function IntegrationsLayout({ children }: { children: React.ReactNode }) {
  await requirePagePermission("channels.view", "/integrations");
  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-1">
      <IntegrationsSubnav />
      {children}
    </div>
  );
}