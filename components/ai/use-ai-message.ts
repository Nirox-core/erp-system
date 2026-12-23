"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import type { AiTextIssue } from "@/lib/ai/dto";
import type { ActionFailure } from "@/lib/db/errors";

import type { AiOutcome } from "./use-ai-request";

/** Machine tokens the backend puts in `detail` for OM091-OM093. SQL guard tokens share one plain wording. */
const REASONS = [
  "timeout", "unavailable", "rate_limited", "refusal", "max_tokens", "invalid_output", "schema_enforcement_failed", "auth_failed", "bad_request", "unverified_numbers",
  "too_many_failures", "internal", "query_failed", "ai_live_not_enabled", "api_key_missing", "unknown_provider", "invalid_model", "analytics_database_missing", "analytics_role_missing",
] as const;
type Reason = (typeof REASONS)[number];
const FILE_REASONS = ["empty", "too_large", "unsupported_type"] as const;

export type AiProblem = NonNullable<AiTextIssue> | ActionFailure;

/** Plain, translated text for any AI failure or text issue. */
export function useAiMessage() {
  const t = useTranslations("ai");
  const tErrors = useTranslations("errors");
  return useCallback(
    (problem: AiProblem | "lost"): string => {
      if (problem === "lost") return t("problem.lost");
      const detail = problem.detail ?? "";
      switch (problem.error) {
        case "ai_provider_error":
        case "ai_live_not_enabled":
        case "ai_sql_rejected": {
          if (detail === "not_a_bill" || detail === "no_lines_found") return t(`problem.${detail}`);
          const known = REASONS.find((r): r is Reason => r === detail);
          return tErrors(problem.error, { detail: t(`reason.${known ?? (problem.error === "ai_sql_rejected" ? "unsafe_sql" : "internal")}`) });
        }
        case "ai_credits_exhausted":
        case "ai_view_forbidden":
          return tErrors(problem.error, { detail: "" });
        case "feature_disabled":
          return t("problem.featureOff");
        case "idempotency_conflict":
          return t("problem.alreadySent");
        case "invalid_input": {
          const file = "fieldErrors" in problem ? problem.fieldErrors?.file?.[0] : undefined;
          const reason = FILE_REASONS.find((r) => r === file);
          if (reason) return t(`problem.file_${reason}`);
          if (detail === "conversation_id") return t("problem.conversationFull");
          if (detail === "unit_price") return t("problem.unitPrice");
          return tErrors("invalid_input", { detail: "" });
        }
        default:
          return tErrors(problem.error, { detail: detail ? ` (${detail})` : "" });
      }
    },
    [t, tErrors]
  );
}

/** Just the cause, for places that already show the outcome (the usage log). */
export function useAiReason() {
  const t = useTranslations("ai");
  return useCallback((code: string) => t(`reason.${REASONS.find((r) => r === code) ?? "internal"}`), [t]);
}

/** Null when the outcome is a success. */
export function useOutcomeMessage() {
  const message = useAiMessage();
  return useCallback((outcome: AiOutcome<unknown>) => (outcome.kind === "ok" ? null : message(outcome.kind === "lost" ? "lost" : outcome.failure)), [message]);
}
