"use client";

import { Loader2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";

import { generateAiDigestAction } from "@/app/(dashboard)/ai/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toastError } from "@/components/ui/toaster";
import type { DigestDto, DigestResult } from "@/lib/ai/dto";
import type { DigestKind } from "@/lib/ai/schemas";
import { formatDate, formatDateTime } from "@/lib/format";

import { AiSourceBadges, TextIssueNote } from "./ai-notes";
import { DigestFindings } from "./digest-findings";
import { useOutcomeMessage } from "./use-ai-message";
import { useAiRequest } from "./use-ai-request";

/** The date the server files a digest under: UTC today, or the Monday of the ISO week. */
function currentDigestDate(kind: DigestKind): string {
  const d = new Date();
  if (kind === "weekly") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/**
 * One digest with its refresh button. Reading is free; a refresh recalculates the findings and asks for one new
 * AI summary. The server keys that charge to the findings themselves, so two tabs cannot pay for the same one.
 */
export function DigestPanel({
  kind, digest: initial, history = [], cost, timeZone, variant,
}: {
  kind: DigestKind;
  digest: DigestDto | null;
  history?: DigestDto[];
  cost: number;
  timeZone: string | null;
  variant: "widget" | "page";
}) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const router = useRouter();
  const outcomeMessage = useOutcomeMessage();
  const { pending, run } = useAiRequest();
  const [fresh, setFresh] = useState<DigestResult | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const newest = fresh && (!initial || fresh.digest.updatedAt >= initial.updatedAt) ? fresh.digest : initial;
  const digest = (picked && history.find((d) => d.id === picked && d.id !== newest?.id)) || newest;
  const issue = digest && fresh?.digest.id === digest.id && fresh.digest.updatedAt === digest.updatedAt ? fresh.textIssue : null;
  const Heading = variant === "widget" ? "h2" : "h1";

  async function refresh() {
    setError(null);
    // Rebuild only a digest that is already current; otherwise a cached one from another tab is reused for free.
    const rebuild = newest?.digestDate === currentDigestDate(kind);
    const outcome = await run("digest", { kind, rebuild, from: newest?.updatedAt ?? null }, () => generateAiDigestAction({ kind, refresh: rebuild }));
    if (!outcome) return;
    if (outcome.kind !== "ok") {
      const text = outcomeMessage(outcome) ?? "";
      setError(text);
      toastError(text);
      return;
    }
    setFresh(outcome.data);
    setPicked(null);
    router.refresh();
  }

  return (
    <section aria-labelledby={`ai-digest-${kind}`} id="ai-digest" className={variant === "widget" ? "scroll-mt-20 space-y-4 rounded-lg border bg-card p-4" : "space-y-4"} aria-busy={pending}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Heading id={`ai-digest-${kind}`} className={variant === "widget" ? "text-sm font-semibold" : "text-xl font-semibold tracking-tight"}>
              {t(variant === "widget" ? "digest.widgetTitle" : "digest.title")}
            </Heading>
            {digest ? <AiSourceBadges sandbox={digest.sandbox} computed={digest.source === "deterministic" && !digest.failed} /> : null}
          </div>
          <p className="text-xs tabular-nums text-muted-foreground">
            {digest
              ? t("digest.meta", { date: formatDate(digest.digestDate, locale, "UTC"), updated: formatDateTime(digest.updatedAt, locale, timeZone ?? undefined), days: digest.summary.windowDays })
              : t("digest.none")}
          </p>
        </div>
        <div className="flex flex-col items-start gap-1 sm:items-end">
          <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => void refresh()}>
            {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
            {pending ? t("digest.refreshing") : t("digest.refresh")}
          </Button>
          <p className="text-xs tabular-nums text-muted-foreground">{t("digest.cost", { credits: cost })}</p>
        </div>
      </div>

      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {variant === "page" && history.length > 1 ? (
        <nav aria-label={t("digest.history")} className="flex gap-2 overflow-x-auto pb-1">
          {history.map((d) => (
            <button
              key={d.id}
              type="button"
              disabled={pending}
              aria-pressed={digest?.id === d.id}
              onClick={() => setPicked(d.id)}
              className="min-h-11 shrink-0 cursor-pointer rounded-md border px-3 text-left text-xs tabular-nums text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-pressed:bg-muted aria-pressed:font-medium aria-pressed:text-foreground"
            >
              {formatDate(d.digestDate, locale, "UTC")} · {d.failed ? t("digest.failedShort") : t("digest.findingCount", { count: d.findingsCount })}
            </button>
          ))}
        </nav>
      ) : null}
      {digest ? (
        <>
          {digest.failed ? <Alert variant="destructive">{t("digest.failed")}</Alert> : <p className="max-w-prose whitespace-pre-wrap text-sm leading-relaxed tabular-nums">{digest.narrative}</p>}
          <TextIssueNote issue={issue} />
          {digest.findingsCount > 0 ? <DigestFindings summary={digest.summary} itemLimit={variant === "widget" ? 3 : 10} /> : null}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{t("digest.emptyHint")}</p>
      )}
      {variant === "widget" ? (
        <Link href="/ai/digests" className="inline-flex min-h-11 items-center rounded-md text-sm font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          {t("digest.viewAll")}
        </Link>
      ) : null}
    </section>
  );
}
