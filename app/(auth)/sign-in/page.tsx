import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { SignInForm } from "@/components/auth/auth-forms";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { getServerSessionContext } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("auth");
  return { title: t("signInTitle") };
}

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function safeNext(value: string | string[] | undefined): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  if (!v || !v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\") || v.length > 512) return null;
  return v;
}

export default async function SignInPage({ searchParams }: Props) {
  // DB-verified check (not just the JWT signature) so a revoked session never loops.
  const session = await getServerSessionContext();
  if (session.userId) redirect(session.tenantId ? "/dashboard" : "/onboarding");
  const t = await getTranslations("auth");
  const next = safeNext((await searchParams).next);
  return (
    <Card>
      <CardHeader>
        <h1 className="text-lg font-semibold leading-none">{t("signInTitle")}</h1>
        <CardDescription>{t("signInSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent>
        <SignInForm next={next} />
      </CardContent>
    </Card>
  );
}
