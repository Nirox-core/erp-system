"use client";

import { ChevronRight, Download } from "lucide-react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { CopilotMessageDto } from "@/lib/ai/dto";

import { AiNote, AiSourceBadges } from "./ai-notes";
import { AiResultTable } from "./ai-result-table";

/** Recharts is only downloaded once an answer has a chart. */
const AiResultChart = dynamic(() => import("./ai-result-chart"), { ssr: false, loading: () => <Skeleton className="h-56 w-full" /> });

export function UserQuestion({ children }: { children: string }) {
  const t = useTranslations("ai");
  return (
    <div className="flex justify-end">
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm">
        <span className="sr-only">{t("copilot.you")}: </span>
        {children}
      </p>
    </div>
  );
}

export function CopilotAnswerCard({ message }: { message: CopilotMessageDto }) {
  const t = useTranslations("ai");
  const { result, chart } = message;
  const rows = result?.rows.length ?? 0;
  const computed = message.answerSource === "computed";
  const title = message.title ?? t("copilot.answer");
  return (
    <article className="space-y-3 rounded-lg border p-4" aria-label={title}>
      <header className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="min-w-0 text-sm font-semibold">{title}</h3>
        <AiSourceBadges sandbox={message.sandbox} computed={computed} />
      </header>
      <p className="max-w-prose whitespace-pre-wrap break-words text-sm leading-relaxed tabular-nums">{message.content}</p>
      {computed && rows > 0 ? (
        <AiNote>
          <p>{t("copilot.computedNote")}</p>
        </AiNote>
      ) : null}
      {result && rows > 0 ? (
        <>
          {chart && chart.type !== "table" ? <AiResultChart result={result} chart={chart} /> : null}
          <AiResultTable result={result} caption={t("copilot.tableLabel", { title })} />
        </>
      ) : null}
      <footer className="flex flex-wrap items-start justify-between gap-2">
        {message.sql ? (
          <details className="group min-w-0 flex-1 basis-64">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
              {t("copilot.verifiedSql")}
            </summary>
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">{t("copilot.verifiedSqlHint", { views: message.views.join(", ") })}</p>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 font-mono text-xs" tabIndex={0}>
                {message.sql}
              </pre>
            </div>
          </details>
        ) : null}
        {result && rows > 0 ? (
          <Button asChild variant="outline" size="sm" className="min-h-11">
            <a href={`/api/ai/messages/${message.id}/export`} download>
              <Download aria-hidden="true" />
              {t("copilot.exportCsv")}
            </a>
          </Button>
        ) : null}
      </footer>
    </article>
  );
}
