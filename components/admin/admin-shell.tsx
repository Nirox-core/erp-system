import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { IdleSignOut } from "@/components/shell/idle-sign-out";
import { Toaster } from "@/components/ui/toaster";

import { AdminSubnav } from "./admin-subnav";

export async function AdminShell({ children }: { children: React.ReactNode }) {
  const t = await getTranslations("admin");
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b px-4 py-4 sm:px-8">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t("platformBadge")}</p>
            <h1 className="text-lg font-semibold tracking-tight">{t("title")}</h1>
          </div>
          <Link href="/dashboard" className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline-offset-4 hover:underline">
            {t("backToApp")}
          </Link>
        </div>
      </header>
      <div className="mx-auto w-full max-w-7xl space-y-4 px-4 py-6 sm:px-8">
        <AdminSubnav />
        {children}
      </div>
      <IdleSignOut />
      <Toaster />
    </div>
  );
}