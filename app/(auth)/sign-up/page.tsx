import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { SignUpForm } from "@/components/auth/auth-forms";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { getServerSessionContext, noWorkspacePath } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("auth");
  return { title: t("signUpTitle") };
}

export default async function SignUpPage() {
  const session = await getServerSessionContext();
  if (session.userId) redirect(session.tenantId ? "/dashboard" : noWorkspacePath(session));
  const t = await getTranslations("auth");
  return (
    <Card>
      <CardHeader>
        <h1 className="text-lg font-semibold leading-none">{t("signUpTitle")}</h1>
        <CardDescription>{t("signUpSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent>
        <SignUpForm />
      </CardContent>
    </Card>
  );
}
