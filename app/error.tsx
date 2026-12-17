"use client";

import { useTranslations } from "next-intl";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";

/** Route error boundary: the server already logged the error; show the digest for support. */
export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = useTranslations("errors");
  useEffect(() => {
    console.error("[route-error]", error.digest ?? error.message);
  }, [error]);
  return (
    <main id="main" className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-lg font-semibold">{t("errorTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("errorBody")}</p>
      {error.digest ? <p className="font-mono text-xs text-muted-foreground tabular-nums">{error.digest}</p> : null}
      <div className="flex gap-2">
        <Button type="button" onClick={reset} className="min-h-11 cursor-pointer">
          {t("retry")}
        </Button>
        <Button asChild variant="outline" className="min-h-11">
          <a href="/dashboard">{t("goToDashboard")}</a>
        </Button>
      </div>
    </main>
  );
}
