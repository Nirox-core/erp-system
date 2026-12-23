import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { signOutAction } from "@/app/(auth)/actions";
import { stopImpersonationAction } from "@/app/admin/actions";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";

async function exitImpersonationAndRedirect(): Promise<void> {
  "use server";
  const res = await stopImpersonationAction();
  if (res.ok) {
    const { redirect } = await import("next/navigation");
    redirect("/admin");
  }
}

export async function WorkspaceSuspendedNotice({ showExitImpersonation }: { showExitImpersonation?: boolean }) {
  const t = await getTranslations("shell");
  return (
    <div className="mx-auto max-w-lg space-y-4">
      <Alert variant="destructive">
        <h1 className="text-base font-semibold">{t("workspaceSuspendedTitle")}</h1>
        <p className="mt-1 text-sm">{t("workspaceSuspendedBody")}</p>
      </Alert>
      <div className="flex flex-wrap gap-2">
        {showExitImpersonation ? (
          <form action={exitImpersonationAndRedirect}>
            <Button type="submit" className="min-h-11 cursor-pointer">
              {t("exitImpersonation")}
            </Button>
          </form>
        ) : null}
        <form action={signOutAction}>
          <Button type="submit" variant="outline" className="min-h-11 cursor-pointer">
            {t("signOutSuspended")}
          </Button>
        </form>
        <Button type="button" variant="ghost" className="min-h-11" asChild>
          <Link href="/help">{t("help")}</Link>
        </Button>
      </div>
    </div>
  );
}