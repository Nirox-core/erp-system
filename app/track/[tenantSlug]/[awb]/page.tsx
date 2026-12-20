import { getPublicTracking } from "@/lib/logistics/public-tracking";
import { PublicTrackingPortal, PublicTrackingUnavailable } from "@/components/logistics/public-tracking-portal";

export const dynamic = "force-dynamic";

type PublicTrackPageProps = {
  params: Promise<{ tenantSlug: string; awb: string }>;
};

export default async function PublicTrackPage({ params }: PublicTrackPageProps) {
  const { tenantSlug, awb } = await params;
  const result = await getPublicTracking(tenantSlug, awb);
  if (!result.ok) {
    return <PublicTrackingUnavailable />;
  }
  return <PublicTrackingPortal tracking={result.tracking} timeZone={result.timeZone} />;
}