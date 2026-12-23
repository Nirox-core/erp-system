import Link from "next/link";
import { forbidden } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { DigestPanel } from "@/components/ai/digest-panel";
import { listAiDigests } from "@/lib/ai/queries";
import { AI_CREDIT_COST } from "@/lib/ai/runtime";
import { DIGEST_KINDS } from "@/lib/ai/schemas";
import { requirePagePermission } from "@/lib/auth/guards";
import { OrdersForbiddenError } from "@/lib/orders/queries";
import { getShellData } from "@/lib/tenant/queries";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export default async function DigestsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePagePermission("ai.insights", "/ai/digests");
  const t = await getTranslations("ai");
  const raw = await searchParams;
  const kind = DIGEST_KINDS.find((k) => k === raw.kind) ?? "daily";
  try {
    const [digests, shell] = await Promise.all([listAiDigests(kind), getShellData()]);
    return (
      <div className="space-y-4">
        <nav aria-label={t("digest.period")} className="inline-flex rounded-md border p-0.5">
          {DIGEST_KINDS.map((k) => (
            <Link
              key={k}
              href={k === "daily" ? "/ai/digests" : `/ai/digests?kind=${k}`}
              aria-current={k === kind ? "page" : undefined}
              className={cn(
                "inline-flex min-h-11 items-center rounded px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                k === kind ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {t(`digest.kind.${k}`)}
            </Link>
          ))}
        </nav>
        <DigestPanel key={kind} kind={kind} digest={digests[0] ?? null} history={digests} cost={AI_CREDIT_COST.digest} timeZone={shell.tenant.timezone} variant="page" />
      </div>
    );
  } catch (err) {
    if (err instanceof OrdersForbiddenError) forbidden();
    throw err;
  }
}
