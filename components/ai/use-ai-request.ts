"use client";

import { useCallback, useRef, useState } from "react";

import { newIdempotencyKey } from "@/components/commerce/idempotency";
import type { ActionFailure, ActionResultWith } from "@/lib/db/errors";

export type AiOutcome<T> =
  | { kind: "ok"; data: T }
  | { kind: "failed"; failure: ActionFailure }
  /** No reply reached the browser. The server may still have finished and charged. */
  | { kind: "lost" };

/**
 * One request at a time, each with its own requestKey. A second click while one is running sends nothing. After
 * a lost reply the same input reuses its key, so a retry can never be charged twice; a changed input or any
 * reply from the server ends the key.
 */
export function useAiRequest({ keepKeyOnConflict = false }: { keepKeyOnConflict?: boolean } = {}) {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const active = useRef<{ key: string; input: string } | null>(null);

  const run = useCallback(
    async <T>(label: string, input: unknown, call: (requestKey: string) => Promise<ActionResultWith<T>>): Promise<AiOutcome<T> | null> => {
      if (busy.current) return null;
      busy.current = true;
      setPending(true);
      const fingerprint = JSON.stringify(input) ?? "";
      if (active.current?.input !== fingerprint) active.current = { key: newIdempotencyKey(), input: fingerprint };
      try {
        const result = await call(active.current.key);
        if (result.ok) {
          active.current = null;
          return { kind: "ok", data: result.data };
        }
        if (!(keepKeyOnConflict && result.error === "idempotency_conflict")) active.current = null;
        return { kind: "failed", failure: result };
      } catch (err) {
        console.error(`[ai:${label}] no reply from the server`, err);
        return { kind: "lost" };
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    [keepKeyOnConflict]
  );

  return { pending, run };
}
