"use client";

import { Calculator, FlaskConical, Info } from "lucide-react";
import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { AiTextIssue } from "@/lib/ai/dto";

import { useAiMessage } from "./use-ai-message";

/** Every AI result says where it came from: simulated output and computed wording are never passed off as a model's. */
export function AiSourceBadges({ sandbox, computed }: { sandbox: boolean; computed: boolean }) {
  const t = useTranslations("ai");
  if (!sandbox && !computed) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {sandbox ? (
        <StatusBadge tone="info" className="gap-1">
          <FlaskConical className="size-3" aria-hidden="true" />
          {t("badge.sandbox")}
        </StatusBadge>
      ) : null}
      {computed ? (
        <StatusBadge tone="neutral" className="gap-1">
          <Calculator className="size-3" aria-hidden="true" />
          {t("badge.computed")}
        </StatusBadge>
      ) : null}
    </span>
  );
}

export function AiNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="note">
      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-0.5">{children}</div>
    </div>
  );
}

/** Why the AI wording is missing. The figures beside it are complete either way. */
export function TextIssueNote({ issue }: { issue: AiTextIssue }) {
  const t = useTranslations("ai");
  const message = useAiMessage();
  if (!issue) return null;
  const sameWork = issue.error === "idempotency_conflict" || issue.error === "stale";
  return (
    <AiNote>
      <p className="font-medium text-foreground">{t("textIssueTitle")}</p>
      <p>{sameWork ? t("problem.otherTab") : message(issue)}</p>
    </AiNote>
  );
}
