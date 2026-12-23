"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState } from "react";

import { adminGrantAiCreditsAction } from "@/app/admin/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { formatNumber } from "@/lib/format";
import type { AiCreditGrantResult, PlatformTenantDetail } from "@/lib/platform/dto";

const MAX_GRANT = 1_000_000;

/** One-off credits for the current month. The request key is kept until a reply arrives, so sending the same grant again cannot add it twice. */
export function AiCreditsForm({ tenantId, usage }: { tenantId: string; usage: PlatformTenantDetail["usage"][number] | undefined }) {
  const t = useTranslations("admin");
  const locale = useLocale();
  const message = useActionMessage();
  const router = useRouter();
  const busy = useRef(false);
  const attempt = useRef<{ key: string; signature: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [granted, setGranted] = useState<AiCreditGrantResult | null>(null);
  const n = (v: number) => formatNumber(v, locale);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) return;
    const form = event.currentTarget;
    const fd = new FormData(form);
    const credits = Number(fd.get("credits"));
    const reason = String(fd.get("reason") ?? "").trim();
    setGranted(null);
    if (!Number.isInteger(credits) || credits < 1 || credits > MAX_GRANT) return setError(t("grantInvalid", { max: n(MAX_GRANT) }));
    if (reason.length < 5) return setError(t("grantReasonShort"));
    setError(null);
    const signature = `${tenantId}:${credits}:${reason}`;
    if (attempt.current?.signature !== signature) attempt.current = { key: newIdempotencyKey(), signature };
    busy.current = true;
    setPending(true);
    try {
      const result = await adminGrantAiCreditsAction({ tenantId, credits, reason, requestKey: attempt.current.key });
      if (!result.ok) return setError(message(result));
      attempt.current = null;
      setGranted(result.data);
      form.reset();
      router.refresh();
    } catch (err) {
      console.error("[admin] no reply to an AI credit grant", err);
      setError(t("grantLost"));
      router.refresh();
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form className="border-t pt-4" onSubmit={(e) => void onSubmit(e)} aria-busy={pending}>
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <div className="space-y-0.5">
          <h3 className="text-sm font-medium">{t("grantTitle")}</h3>
          <p className="text-xs text-muted-foreground">{t("grantHint")}</p>
          {usage ? (
            <p className="text-xs tabular-nums text-muted-foreground">
              {usage.limit === null ? t("grantUnlimited", { used: n(usage.used) }) : t("grantUsage", { used: n(usage.used), limit: n(usage.limit) })}
            </p>
          ) : null}
        </div>
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {granted ? (
          <Alert variant="success" className="tabular-nums">
            {granted.remaining === null ? t("grantDoneUnlimited", { granted: n(granted.granted) }) : t("grantDone", { granted: n(granted.granted), remaining: n(granted.remaining) })}
          </Alert>
        ) : null}
        <div className="space-y-1">
          <Label htmlFor="grant-credits">{t("grantCredits")}</Label>
          <Input id="grant-credits" name="credits" type="number" inputMode="numeric" min={1} max={MAX_GRANT} step={1} required className="min-h-11 tabular-nums" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="grant-reason">{t("grantReason")}</Label>
          <Textarea id="grant-reason" name="reason" rows={2} required minLength={5} maxLength={500} />
        </div>
        <Button type="submit" className="min-h-11 w-full">{pending ? t("grantPending") : t("grantSubmit")}</Button>
      </fieldset>
    </form>
  );
}
