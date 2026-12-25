"use client";

import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { toastError } from "@/components/ui/toaster";
import { requestRefresh } from "@/lib/session/refresh-event";
import { cn } from "@/lib/utils";

/** Loads the current page's data again. The address, filters and anything typed into a form stay as they are. */
export function RefreshButton() {
  const t = useTranslations("shell");
  const tErrors = useTranslations("errors");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [used, setUsed] = useState(false);

  function refresh() {
    if (pending) return;
    // Without a connection the router falls back to loading the page anew, and what was typed is gone.
    if (!navigator.onLine) return toastError(tErrors("noReply"));
    setUsed(true);
    startTransition(() => router.refresh());
    requestRefresh();
  }

  return (
    <>
      <button
        type="button"
        onClick={refresh}
        aria-disabled={pending}
        aria-label={t("refresh")}
        title={t("refresh")}
        className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring lg:size-9"
      >
        <RefreshCw className={cn("size-4", pending && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
      </button>
      <span className="sr-only" role="status">
        {used ? (pending ? t("refreshing") : t("refreshed")) : ""}
      </span>
    </>
  );
}
