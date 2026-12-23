import { FlagsWorkbench } from "@/components/admin/flags-workbench";
import { listPlatformFlags } from "@/lib/platform/queries";

export const dynamic = "force-dynamic";

export default async function AdminFlagsPage() {
  const flags = await listPlatformFlags();
  return <FlagsWorkbench flags={flags} />;
}