"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import { useActionMessage } from "@/components/settings/use-action-message";
import type { ActionFailure } from "@/lib/db/errors";

/** useActionMessage() plus the refusals whose detail is too general a word ("quantity") for the shared list. */
export function useReturnsMessage() {
  const t = useTranslations("returns.refusal");
  const message = useActionMessage();
  return useCallback(
    (failure: ActionFailure): string => {
      if (failure.error === "return_exceeds" && (failure.detail === "quantity" || failure.detail === "order_state")) return t(failure.detail);
      if (failure.error === "payment_mismatch" && failure.detail === "method") return t("method");
      return message(failure);
    },
    [t, message]
  );
}

/** Sentences of the returns desk where the shared one is too general: amounts, refund method and reference. */
export function useReturnsSentence() {
  const t = useTranslations("returns");
  const tRefunds = useTranslations("refunds");
  const tErrors = useTranslations("errors.field");
  return useCallback(
    (field: string, code: string): string | null => {
      if (code === "must_be_positive") return tErrors("not_positive");
      if (code === "invalid" && field === "claimedAmount") return t("claimRange");
      if (code === "invalid" && field === "reimbursedAmount") return t("reimbursedRange");
      if (code === "required" && field === "method") return tRefunds("methodRequired");
      if (code === "required" && field === "reference") return tRefunds("referenceRequired");
      return null;
    },
    [t, tRefunds, tErrors]
  );
}
