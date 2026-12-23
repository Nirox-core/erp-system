import { getTranslations } from "next-intl/server";

import { signOutAction } from "@/app/(auth)/actions";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";

export async function WorkspaceSuspendedNotice() {
  const t = await getTranslations("shell");
  return (
    <div className="mx-auto max-w-lg space-y-4">
      <Alert variant="destructive">
        <h1 className="text-base font-semibold">{t("workspaceSuspendedTitle")}</h1>
        <p className="mt-1 text-sm">{t("workspaceSuspendedBody")}</p>
      </Alert>
      <div className="flex flex-wrap gap-2">
        <form action={signOutAction}>
          <Button type="submit" variant="outline" className="min-h-11 cursor-pointer">
            {t("signOutSuspended")}
          </Button>
        </form>
      </div>
    </div>
  );
}