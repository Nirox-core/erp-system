import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { SignInForm } from "@/components/auth/auth-forms";
import { SignedOutSignal } from "@/components/auth/signed-out-signal";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { getServerSessionContext, noWorkspacePath } from "@/lib/auth/server";
import { safeNext } from "@/lib/auth/sign-in-url";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("auth");
  return { title: t("signInTitle") };
}

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function SignInPage({ searchParams }: Props) {
  // DB-verified check (not just the JWT signature) so a revoked session never loops.
  const session = await getServerSessionContext();
  const params = await searchParams;
  const next = safeNext(first(params.next));
  // Signed in again in another tab: this one goes back to its own page.
  if (session.userId) redirect(session.tenantId ? (next ?? "/dashboard") : noWorkspacePath(session, next));
  const t = await getTranslations("auth");
  return (
    <Card>
      <CardHeader>
        <h1 className="text-lg font-semibold leading-none">{t("signInTitle")}</h1>
        <CardDescription>{t("signInSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {first(params.reason) === "idle" ? <Alert role="status">{t("idleSignedOut")}</Alert> : null}
        {/* While Auth does not answer nobody knows: the other tabs keep their pages and what was typed there. */}
        {session.uncertain && !session.endedByInactivity ? null : <SignedOutSignal />}
        <SignInForm next={next} />
      </CardContent>
    </Card>
  );
}
