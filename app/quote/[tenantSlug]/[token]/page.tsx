import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";

import { PublicQuotePortal, PublicQuoteUnavailable } from "@/components/quote/public-quote-portal";
import { getPublicQuote } from "@/lib/crm/public-quote";

export const dynamic = "force-dynamic";

type PublicQuotePageProps = {
  params: Promise<{ tenantSlug: string; token: string }>;
};

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("publicQuote");
  return {
    title: t("title"),
    robots: { index: false, follow: false, nocache: true },
    referrer: "no-referrer",
  };
}

export default async function PublicQuotePage({ params }: PublicQuotePageProps) {
  const { tenantSlug, token } = await params;
  const result = await getPublicQuote(tenantSlug, token);
  if (!result.ok) return <PublicQuoteUnavailable reason={result.reason} />;
  const pdfHref = result.quote.state === "expired" ? null : `/quote/${tenantSlug}/${token}/pdf`;
  return <PublicQuotePortal quote={result.quote} timeZone={result.timeZone} tenantSlug={tenantSlug} linkSecret={token} pdfHref={pdfHref} />;
}
