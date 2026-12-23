"use client";

import { Copy } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { rotateMarketplaceWebhookSecretAction } from "@/app/(dashboard)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastError, toastSuccess, useActionErrorToast } from "@/components/ui/toaster";

type Conn = { id: string; channel: string; label: string };

export function WebhookSecretCard({ connections }: { connections: Conn[] }) {
  const t = useTranslations("alerts");
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const eligible = connections.filter((c) => ["flipkart", "shopify", "woocommerce"].includes(c.channel));
  const [connectionId, setConnectionId] = useState(eligible[0]?.id ?? "");
  const [pasted, setPasted] = useState("");
  const [revealed, setRevealed] = useState<{ secret: string | null; webhookPath: string } | null>(null);
  // Shopify signs with the key shown in its admin: it must be pasted, never generated here.
  const needsPaste = eligible.find((c) => c.id === connectionId)?.channel === "shopify";

  function rotate() {
    if (!connectionId) return;
    startTransition(async () => {
      const result = await rotateMarketplaceWebhookSecretAction({ connectionId, ...(needsPaste ? { secret: pasted.trim() } : {}) });
      if (result.ok) {
        setRevealed({ secret: result.data.secret, webhookPath: result.data.webhookPath });
        setPasted("");
      } else reportError(result);
    });
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toastSuccess(t("copied"));
    } catch {
      toastError(t("copyFailed"));
    }
  }

  if (eligible.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("webhookSecretTitle")}</CardTitle>
        <CardDescription>{t("webhookSecretSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Select
          value={connectionId}
          onValueChange={(v) => {
            setConnectionId(v);
            setRevealed(null);
          }}
        >
          <SelectTrigger aria-label={t("webhookSelectConnection")} className="min-h-11 cursor-pointer">
            <SelectValue placeholder={t("webhookSelectConnection")} />
          </SelectTrigger>
          <SelectContent>
            {eligible.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {needsPaste ? (
          <div className="space-y-1.5">
            <Label htmlFor="webhookPaste">{t("webhookPasteLabel")}</Label>
            <Input id="webhookPaste" type="password" autoComplete="off" className="min-h-11" value={pasted} onChange={(e) => setPasted(e.target.value)} />
          </div>
        ) : null}
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending || !connectionId || (needsPaste && pasted.trim().length < 32)} onClick={rotate}>
          {t("webhookRotate")}
        </Button>
        {revealed ? (
          <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            <p className="font-medium text-amber-900 dark:text-amber-100">{t("webhookOnceWarning")}</p>
            <p className="text-xs text-muted-foreground">{t("webhookPathLabel")}</p>
            <code className="block break-all rounded bg-muted px-2 py-1 text-xs tabular-nums">{revealed.webhookPath}</code>
            {revealed.secret ? (
              <>
                <p className="text-xs text-muted-foreground">{t("webhookSecretLabel")}</p>
                <CopyRow value={revealed.secret} onCopy={() => copy(revealed.secret!)} />
              </>
            ) : (
              <p className="text-xs text-muted-foreground">{t("webhookPastedOnly")}</p>
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function CopyRow({ value, onCopy }: { value: string; onCopy: () => void }) {
  const t = useTranslations("alerts");
  return (
    <div className="flex gap-2">
      <code className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 text-xs">{value}</code>
      <Button type="button" size="icon" variant="outline" className="size-11 shrink-0 cursor-pointer" aria-label={t("copy")} onClick={onCopy}>
        <Copy className="size-4" aria-hidden="true" />
      </Button>
    </div>
  );
}