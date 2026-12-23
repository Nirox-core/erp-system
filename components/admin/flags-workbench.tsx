"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { adminSetFeatureFlagAction } from "@/app/admin/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { PlatformFlag } from "@/lib/platform/dto";

export function FlagsWorkbench({ flags }: { flags: PlatformFlag[] }) {
  const t = useTranslations("admin");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [flagKey, setFlagKey] = useState("");
  const [enabled, setEnabled] = useState<"true" | "false" | "inherit">("true");

  function onSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    setError(null);
    startTransition(async () => {
      const result = await adminSetFeatureFlagAction({
        tenantId: null,
        flagKey: String(fd.get("flagKey") ?? ""),
        enabled: enabled === "inherit" ? null : enabled === "true",
        reason: String(fd.get("reason") ?? ""),
      });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
      } else router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t("flagsTitle")}</h2>
        <p className="text-sm text-muted-foreground">{t("flagsSubtitle")}</p>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <form className="mx-auto max-w-lg space-y-3 rounded-lg border p-4" onSubmit={onSave}>
        <div className="space-y-1">
          <Label htmlFor="flag-key">{t("flagKey")}</Label>
          <Input id="flag-key" name="flagKey" value={flagKey} onChange={(e) => setFlagKey(e.target.value)} className="min-h-11 font-mono" required pattern="[a-z][a-z0-9_]{1,59}" />
        </div>
        <NativeSelect aria-label={t("platformDefault")} value={enabled} onChange={(e) => setEnabled(e.target.value as typeof enabled)} className="min-h-11">
          <option value="true">{t("flagOn")}</option>
          <option value="false">{t("flagOff")}</option>
          <option value="inherit">{t("flagInherit")}</option>
        </NativeSelect>
        <Textarea aria-label={t("reasonRequired")} name="reason" rows={2} required minLength={5} placeholder={t("reasonRequired")} />
        <Button type="submit" className="min-h-11 w-full" disabled={pending}>
          {t("saveFlag")}
        </Button>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("flagKey")}</TableHead>
              <TableHead>{t("platformDefault")}</TableHead>
              <TableHead className="text-right">{t("tenantsOn")}</TableHead>
              <TableHead className="text-right">{t("tenantsOff")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {flags.map((flag) => (
              <TableRow key={flag.key}>
                <TableCell className="font-mono text-sm">{flag.key}</TableCell>
                <TableCell>{flag.platformValue === null ? t("flagInherit") : flag.platformValue ? t("flagOn") : t("flagOff")}</TableCell>
                <TableCell className="text-right tabular-nums">{flag.tenantsOn}</TableCell>
                <TableCell className="text-right tabular-nums">{flag.tenantsOff}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}