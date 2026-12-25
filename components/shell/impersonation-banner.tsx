"use client";

import { ShieldAlert } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";

import { stopImpersonationAction } from "@/app/admin/actions";
import type { ImpersonationState } from "@/lib/auth/server";
import { formatDateTime } from "@/lib/format";
import { reloadUnattended } from "@/lib/session/auto-reload";
import { announceSupportSessionChange } from "@/components/shell/support-session-sync";
import { Button } from "@/components/ui/button";
import { useActionErrorToast } from "@/components/ui/toaster";

export function ImpersonationBanner({ impersonation }: { impersonation: ImpersonationState }) {
  const t = useTranslations("shell");
  const locale = useLocale();
  const router = useRouter();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  // A lapsed session must not leave the customer's screens open for typing. The floor avoids a reload loop on a fast client clock.
  useEffect(() => {
    const delay = Math.max(new Date(impersonation.expiresAt).getTime() - Date.now(), 30_000);
    const timer = window.setTimeout(reloadUnattended, delay);
    return () => window.clearTimeout(timer);
  }, [impersonation.expiresAt]);
  const expiresLabel = formatDateTime(impersonation.expiresAt, locale);

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/50 bg-amber-500/15 px-3 py-2 text-sm text-amber-950 dark:text-amber-100"
    >
      <p className="flex min-w-0 flex-1 items-start gap-2 font-medium">
        <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          {t("impersonationActive", { tenant: impersonation.targetTenantName, expires: expiresLabel })}
        </span>
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11 shrink-0 cursor-pointer border-amber-600/40 bg-background/80"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const res = await stopImpersonationAction();
            if (!res.ok) {
              reportError(res);
              return;
            }
            announceSupportSessionChange();
            router.push("/admin");
            router.refresh();
          })
        }
      >
        {pending ? t("exitingImpersonation") : t("exitImpersonation")}
      </Button>
    </div>
  );
}