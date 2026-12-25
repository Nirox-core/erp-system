import { useTranslations } from "next-intl";

import { signOutAction } from "@/app/(auth)/actions";
import { PendingButton } from "@/components/account/form-parts";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export function AuthCard({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <h1 className="text-lg font-semibold leading-none">{title}</h1>
        {subtitle ? <CardDescription>{subtitle}</CardDescription> : null}
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

/** The way out of the pages that stand between signing in and the app. */
export function SignOutFooter({ email = null }: { email?: string | null }) {
  const t = useTranslations("auth");
  return (
    <div className="border-t pt-4 text-center">
      {email ? <p className="mb-2 truncate text-xs text-muted-foreground">{email}</p> : null}
      <form action={signOutAction}>
        <PendingButton label={t("signOut")} variant="outline" className="w-full" />
      </form>
    </div>
  );
}

export function AuthCardSkeleton() {
  return (
    <Card aria-busy="true">
      <CardHeader>
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-4 w-full" />
      </CardHeader>
      <CardContent className="space-y-4">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-11 w-full" />
        <Skeleton className="h-11 w-full" />
      </CardContent>
    </Card>
  );
}
