"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { acceptInvitationAction } from "@/app/onboarding/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export type InvitationView = { id: string; tenantName: string; roleLabel: string; expiresLabel: string };

export function InvitationList({ invitations }: { invitations: InvitationView[] }) {
  const t = useTranslations("onboarding");
  const tErr = useTranslations("errors");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  function accept(id: string) {
    setPendingId(id);
    setError(null);
    startTransition(async () => {
      const result = await acceptInvitationAction({ invitationId: id });
      setError(tErr(result.error, { detail: "" }));
      setPendingId(null);
    });
  }

  return (
    <div className="space-y-3">
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <ul className="divide-y rounded-md border">
        {invitations.map((inv) => (
          <li key={inv.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{inv.tenantName}</p>
              <p className="text-xs text-muted-foreground">
                {t("invitationRole", { role: inv.roleLabel })} ·{" "}
                <span className="tabular-nums">{t("invitationExpires", { date: inv.expiresLabel })}</span>
              </p>
            </div>
            <Button
              type="button"
              className="min-h-11 cursor-pointer"
              disabled={pendingId !== null}
              onClick={() => accept(inv.id)}
            >
              {pendingId === inv.id ? t("accepting") : t("accept")}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
