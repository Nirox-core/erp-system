import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";

import { ForgotPassword } from "@/components/account/password-forms";
import { firstParam, type PageSearchParams } from "@/lib/search-params";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("account.forgot");
  return { title: t("title") };
}

export default async function ForgotPasswordPage({ searchParams }: { searchParams: PageSearchParams }) {
  const params = await searchParams;
  return <ForgotPassword linkInvalid={firstParam(params.error) === "link_invalid"} />;
}
