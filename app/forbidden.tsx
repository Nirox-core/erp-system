import { ShieldAlert } from "lucide-react";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { Button } from "@/components/ui/button";

/** Rendered with HTTP 403 whenever a server component calls forbidden(). */
export default async function ForbiddenPage() {
  const t = await getTranslations("errors");
  return (
    <main id="main" className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center gap-3 p-6 text-center">
      <span className="flex size-10 items-center justify-center rounded-full border">
        <ShieldAlert className="size-5 text-muted-foreground" aria-hidden="true" />
      </span>
      <h1 className="text-lg font-semibold">
        <span className="tabular-nums">403</span> · {t("forbiddenTitle")}
      </h1>
      <p className="text-sm text-muted-foreground">{t("forbiddenGeneric")}</p>
      <Button asChild variant="outline" className="min-h-11">
        <Link href="/dashboard">{t("goToDashboard")}</Link>
      </Button>
    </main>
  );
}
