"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import type { ActionFailure } from "@/lib/db/errors";

/** Maps a server ActionFailure to a localized, user-facing message. */
export function useActionMessage() {
  const t = useTranslations("errors");
  return useCallback(
    (failure: ActionFailure) => t(failure.error, { detail: failure.detail ? ` (${failure.detail})` : "" }),
    [t]
  );
}
