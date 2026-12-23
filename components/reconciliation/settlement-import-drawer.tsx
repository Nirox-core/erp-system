"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { generateSandboxSettlementAction, importSettlementCsvAction } from "@/app/(dashboard)/reconciliation/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import { CsvRejectionAlert } from "./csv-rejection";
import type { CsvRejection } from "@/lib/reconciliation/dto";
import { SANDBOX_SETTLEMENT_CHANNELS } from "@/lib/reconciliation/settlement-sandbox";

export function SettlementImportDrawer({ open, sandbox, onClose }: { open: boolean; sandbox: boolean; onClose: () => void }) {
  const t = useTranslations("reconciliation");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rejection, setRejection] = useState<CsvRejection | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<"csv" | "sandbox">("csv");

  function onCsv(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setError(t("csvRequired"));
      return;
    }
    fd.set("file", file);
    fd.set("idempotencyKey", newIdempotencyKey());
    setError(null);
    setRejection(null);
    startTransition(async () => {
      const result = await importSettlementCsvAction(fd);
      if (!result.ok) {
        if ("rowErrors" in result) {
          setRejection(result as CsvRejection);
        } else {
          setError(message(result));
          reportError(result);
        }
        return;
      }
      toastSuccess(t("importSuccess", { flagged: result.data.flaggedCount }));
      router.refresh();
      onClose();
    });
  }

  function onSandbox(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    setError(null);
    setRejection(null);
    startTransition(async () => {
      const result = await generateSandboxSettlementAction({
        channel: String(fd.get("channel")) as (typeof SANDBOX_SETTLEMENT_CHANNELS)[number],
        settlementRef: String(fd.get("settlementRef") ?? ""),
        periodStart: String(fd.get("periodStart") ?? ""),
        periodEnd: String(fd.get("periodEnd") ?? ""),
        idempotencyKey: newIdempotencyKey(),
      });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
        return;
      }
      toastSuccess(t("importSuccess", { flagged: result.data.flaggedCount }));
      router.refresh();
      onClose();
    });
  }

  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{t("importSettlement")}</SheetTitle>
          <SheetDescription>{t("importSettlementHint")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {rejection ? <CsvRejectionAlert rejection={rejection} /> : null}
          <NativeSelect aria-label={t("importSettlement")} value={mode} onChange={(e) => setMode(e.target.value as "csv" | "sandbox")} className="min-h-11">
            <option value="csv">{t("importCsv")}</option>
            {sandbox ? <option value="sandbox">{t("importSandbox")}</option> : null}
          </NativeSelect>
          {mode === "csv" ? (
            <form className="space-y-3" onSubmit={onCsv}>
              <HeaderFields />
              <CsvExtraFields idPrefix="csv" fileRef={fileRef} />
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {pending ? t("importing") : t("importCsv")}
              </Button>
            </form>
          ) : (
            <form className="space-y-3" onSubmit={onSandbox}>
              <HeaderFields sandboxChannel />
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {pending ? t("importing") : t("importSandbox")}
              </Button>
            </form>
          )}
          <Button type="button" variant="outline" className="min-h-11 w-full" onClick={onClose}>
            {tCommon("close")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function HeaderFields({ sandboxChannel }: { sandboxChannel?: boolean }) {
  const t = useTranslations("reconciliation");
  const tChannel = useTranslations("channels");
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + "01";
  return (
    <>
      <div className="space-y-1">
        <Label htmlFor="imp-channel">{t("channel")}</Label>
        {sandboxChannel ? (
          <NativeSelect id="imp-channel" name="channel" className="min-h-11" defaultValue="amazon">
            {SANDBOX_SETTLEMENT_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {tChannel.has(c as "amazon") ? tChannel(c as "amazon") : c}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <Input id="imp-channel" name="channel" className="min-h-11" required placeholder="amazon" />
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor="imp-ref">{t("settlementRef")}</Label>
        <Input id="imp-ref" name="settlementRef" className="min-h-11 font-mono" required />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor="imp-start">{t("periodStart")}</Label>
          <Input id="imp-start" name="periodStart" type="date" className="min-h-11" defaultValue={monthStart} required />
        </div>
        <div className="space-y-1">
          <Label htmlFor="imp-end">{t("periodEnd")}</Label>
          <Input id="imp-end" name="periodEnd" type="date" className="min-h-11" defaultValue={today} required />
        </div>
      </div>
    </>
  );
}

function CsvExtraFields({ idPrefix, fileRef }: { idPrefix: string; fileRef: React.RefObject<HTMLInputElement | null> }) {
  const t = useTranslations("reconciliation");
  return (
    <>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-currency`}>{t("currency")}</Label>
        <Input id={`${idPrefix}-currency`} name="currency" className="min-h-11 font-mono uppercase" required maxLength={3} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-actual`}>{t("actualPayoutOptional")}</Label>
        <Input id={`${idPrefix}-actual`} name="actualPayout" className="min-h-11 tabular-nums" />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-file`}>{t("csvFile")}</Label>
        <Input id={`${idPrefix}-file`} ref={fileRef} type="file" accept=".csv,text/csv" className="min-h-11" required />
      </div>
    </>
  );
}