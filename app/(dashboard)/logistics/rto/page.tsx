import { requirePagePermission } from "@/lib/auth/guards";
import { RtoReceivingDesk } from "@/components/logistics/rto-receiving-desk";
import { getRtoCandidate } from "@/lib/logistics/queries";
import { awbSchema } from "@/lib/logistics/schemas";

export const dynamic = "force-dynamic";

const optional = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) || undefined;

export default async function LogisticsRtoPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePagePermission("logistics.rto", "/logistics/rto");
  const raw = await searchParams;
  const scanned = optional(raw.awb)?.trim() ?? "";
  const parsed = awbSchema.safeParse(scanned);
  const candidate = parsed.success ? await getRtoCandidate(parsed.data) : null;
  return <RtoReceivingDesk candidate={candidate} scannedAwb={parsed.success ? parsed.data : scanned || null} />;
}