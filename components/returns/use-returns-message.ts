"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import { useActionMessage } from "@/components/settings/use-action-message";
import { useFieldMessages } from "@/components/settings/use-field-messages";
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

/** Field messages of an amount: "must_be_positive" has a sentence about stock quantities in the shared list. */
export function useMoneyFieldMessages() {
  const fieldMessages = useFieldMessages();
  return useCallback((codes: readonly string[] | undefined) => fieldMessages(codes?.map((c) => (c === "must_be_positive" ? "not_positive" : c))), [fieldMessages]);
}
