type PublicQuotePageProps = {
  params: Promise<{ tenantSlug: string; token: string }>;
};

/** Phase 5B: Public quotation portal — no cost/margin fields. Shell in Phase 1. */
export default async function PublicQuotePage({ params }: PublicQuotePageProps) {
  const { tenantSlug, token } = await params;
  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-lg font-medium">Quotation</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {tenantSlug} — token preview (Phase 5B)
      </p>
      <p className="sr-only tabular-nums">{token}</p>
    </main>
  );
}