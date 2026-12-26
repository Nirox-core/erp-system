"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

/**
 * Runs a server action. When no answer comes back, the form (and its idempotency key) stays on screen with a
 * message instead of giving way to the error page, so trying again can't book the same movement twice.
 */
export function useActionCall(onLost: (message: string) => void) {
  const t = useTranslations("errors");
  return useCallback(
    async <T,>(run: () => Promise<T>): Promise<T | null> => {
      try {
        return await run();
      } catch (err) {
        console.error("[action] no answer", err);
        onLost(t("noReply"));
        return null;
      }
    },
    [t, onLost]
  );
}
