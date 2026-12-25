"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { EnrollAuthenticator } from "@/components/account/enroll-authenticator";
import { Button } from "@/components/ui/button";

/** `next` was checked on the server. */
export function MfaSetup({ enrolled, optional, email, next }: { enrolled: boolean; optional: boolean; email: string; next: string | null }) {
  const t = useTranslations("account");
  const router = useRouter();
  // The codes come with their own way on, behind the tick.
  const [codesShown, setCodesShown] = useState(false);
  const target = next ?? "/dashboard";
  const forward = next ? t("codes.continue") : t("codes.toDashboard");
  return (
    <div className="space-y-4">
      <EnrollAuthenticator enrolled={enrolled} email={email} doneLabel={forward} onDone={() => router.replace(target)} onCodes={() => setCodesShown(true)} />
      {(optional || enrolled) && !codesShown ? (
        <Button asChild variant="ghost" className="min-h-11 w-full">
          <Link href={target}>{enrolled ? forward : t("setup.notNow")}</Link>
        </Button>
      ) : null}
    </div>
  );
}
