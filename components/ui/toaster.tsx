"use client";

import { X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";

import type { ActionFailure } from "@/lib/db/errors";

const EVENT = "oms:toast";

type Toast = { id: number; message: string };

/** Reports a failed server action to the shell's toaster (no silent failures). */
export function useActionErrorToast() {
  const t = useTranslations("errors");
  return useCallback(
    (failure: ActionFailure) => {
      const message = t(failure.error, { detail: "" });
      window.dispatchEvent(new CustomEvent<string>(EVENT, { detail: message }));
    },
    [t]
  );
}

/** Rendered once by the app shell; announces errors via role="alert". */
export function Toaster() {
  const tCommon = useTranslations("common");
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => {
    let seq = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    function onToast(e: Event) {
      const message = (e as CustomEvent<string>).detail;
      const id = ++seq;
      setToasts((list) => [...list.slice(-2), { id, message }]);
      const timer = setTimeout(() => {
        setToasts((list) => list.filter((x) => x.id !== id));
        timers.delete(timer);
      }, 6000);
      timers.add(timer);
    }
    window.addEventListener(EVENT, onToast);
    return () => {
      window.removeEventListener(EVENT, onToast);
      timers.forEach(clearTimeout);
    };
  }, []);

  return (
    <div className="pointer-events-none fixed inset-x-3 bottom-3 z-[60] flex flex-col items-end gap-2 sm:inset-x-auto sm:right-4">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="alert"
          className="pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-md border border-destructive/40 bg-background px-4 py-3 text-sm shadow-md"
        >
          <p className="flex-1 text-destructive">{toast.message}</p>
          <button
            type="button"
            className="-m-2 inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-label={tCommon("close")}
            onClick={() => setToasts((list) => list.filter((x) => x.id !== toast.id))}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
