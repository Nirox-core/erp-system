type PublicTrackPageProps = {
  params: Promise<{ tenantSlug: string; awb: string }>;
};

/** Phase 6: Public shipment tracking — buyer-safe fields only. Shell in Phase 1. */
export default async function PublicTrackPage({ params }: PublicTrackPageProps) {
  const { tenantSlug, awb } = await params;
  return (
    <main className="mx-auto max-w-lg p-8">
      <h1 className="text-lg font-medium tabular-nums">Tracking</h1>
      <p className="mt-2 text-sm text-muted-foreground tabular-nums">
        {tenantSlug} / {awb}
      </p>
    </main>
  );
}