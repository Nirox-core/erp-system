"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { importFreightCsvAction, simulateCarrierBillsAction } from "@/app/(dashboard)/reconciliation/actions";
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

export function FreightImportDrawer({ open, sandbox, onClose }: { open: boolean; sandbox: boolean; onClose: () => void }) {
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
    const fd = new FormData();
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
      const result = await importFreightCsvAction(fd);
      if (!result.ok) {
        if ("rowErrors" in result) {
          setRejection(result as CsvRejection);
        } else {
          setError(message(result));
          reportError(result);
        }
        return;
      }
      toastSuccess(t("freightImportSuccess", { count: result.data.updated }));
      router.refresh();
      onClose();
    });
  }

  function onSandbox() {
    setError(null);
    setRejection(null);
    startTransition(async () => {
      const result = await simulateCarrierBillsAction({ idempotencyKey: newIdempotencyKey() });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
        return;
      }
      toastSuccess(t("freightImportSuccess", { count: result.data.updated }));
      router.refresh();
      onClose();
    });
  }

  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{t("importFreight")}</SheetTitle>
          <SheetDescription>{t("importFreightHint")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {rejection ? <CsvRejectionAlert rejection={rejection} /> : null}
          <NativeSelect aria-label={t("importFreight")} value={mode} onChange={(e) => setMode(e.target.value as "csv" | "sandbox")} className="min-h-11">
            <option value="csv">{t("importCsv")}</option>
            {sandbox ? <option value="sandbox">{t("simulateBills")}</option> : null}
          </NativeSelect>
          {mode === "csv" ? (
            <form className="space-y-3" onSubmit={onCsv}>
              <div className="space-y-1">
                <Label htmlFor="fr-file">{t("csvFile")}</Label>
                <Input id="fr-file" ref={fileRef} type="file" accept=".csv,text/csv" className="min-h-11" required />
              </div>
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {pending ? t("importing") : t("importCsv")}
              </Button>
            </form>
          ) : (
            <Button type="button" className="min-h-11 w-full" disabled={pending} onClick={onSandbox}>
              {pending ? t("importing") : t("simulateBills")}
            </Button>
          )}
          <Button type="button" variant="outline" className="min-h-11 w-full" onClick={onClose}>
            {tCommon("close")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}