"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { ndrActionSchema } from "@/lib/logistics/schemas";
import { submitNdrAction } from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/format";
import type { NdrCaseDto } from "@/lib/logistics/dto";
import { NDR_ACTIONS } from "@/adapters/courier/types";

export function NdrWorkbench({
  rows,
  canMutate,
  timeZone,
}: {
  rows: NdrCaseDto[];
  canMutate: boolean;
  timeZone: string;
}) {
  const t = useTranslations("logistics");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const caseId = searchParams.get("caseId");
  const open = rows.find((r) => r.id === caseId) ?? null;

  return (
    <div className="space-y-4">
      <h1 className="text-base font-semibold">{t("ndrTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("ndrSubtitle")}</p>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("colAwb")}</TableHead>
              <TableHead>{t("colOrder")}</TableHead>
              <TableHead>{t("ndrAttempts")}</TableHead>
              <TableHead>{t("ndrDeadline")}</TableHead>
              <TableHead>{t("colStatus")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-muted-foreground">
                  —
                </TableCell>
              </TableRow>
            ) : (
              rows.map((c) => (
                <TableRow
                  key={c.id}
                  className="cursor-pointer"
                  onClick={() => {
                    const next = new URLSearchParams(searchParams.toString());
                    next.set("caseId", c.id);
                    router.push(`/logistics/ndr?${next.toString()}`);
                  }}
                >
                  <TableCell>
                    <button type="button" className="min-h-11 font-mono tabular-nums underline-offset-4 hover:underline">{c.awb ?? t("openShipment")}</button>
                  </TableCell>
                  <TableCell className="font-mono tabular-nums">{c.orderNumber ?? "—"}</TableCell>
                  <TableCell className="tabular-nums">{c.attemptCount}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">
                    {c.actionDeadlineAt ? formatDateTime(c.actionDeadlineAt, locale, timeZone) : "—"}
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={c.status === "open" ? "warning" : "neutral"}>{t(`ndrStatus.${c.status}`)}</StatusBadge>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {open ? (
        <NdrActionDrawer ndrCase={open} canMutate={canMutate} onClose={() => {
          const next = new URLSearchParams(searchParams.toString());
          next.delete("caseId");
          router.push(`/logistics/ndr?${next.toString()}`);
        }} />
      ) : null}
    </div>
  );
}

function NdrActionDrawer({
  ndrCase,
  canMutate,
  onClose,
}: {
  ndrCase: NdrCaseDto;
  canMutate: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("logistics");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "ndr-action" });
  const idem = useRef(newIdempotencyKey());

  return (
    <Sheet open onOpenChange={(v) => { if (!v) onClose(); }}>
      <SheetContent key={ndrCase.id} className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader className="pr-14">
          <SheetTitle className="font-mono tabular-nums">{ndrCase.awb}</SheetTitle>
          <SheetDescription>{ndrCase.reason ?? ndrCase.reasonCode}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        {canMutate && ndrCase.status === "open" ? (
          <ErrorForm form={fields}
            className="mt-4 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const action = String(fd.get("action") ?? "");
              if (!NDR_ACTIONS.includes(action as (typeof NDR_ACTIONS)[number])) return;
              setError(null);
              const input = {
                caseId: ndrCase.id,
                expectedUpdatedAt: ndrCase.updatedAt,
                action: action as (typeof NDR_ACTIONS)[number],
                phone: String(fd.get("phone") ?? "") || null,
                addressLine: String(fd.get("addressLine") ?? "") || null,
                note: String(fd.get("note") ?? "") || null,
                idempotencyKey: idem.current,
              };
              if (!fields.validate(ndrActionSchema, input)) return;
              startTransition(async () => {
                const res = await submitNdrAction(input);
                if (!res.ok) setError(fields.report(res));
                else {
                  idem.current = newIdempotencyKey();
                  fields.saved();
                  router.refresh();
                  onClose();
                }
              });
            }}
          >
            <fieldset disabled={pending} className="space-y-3">
              <NdrActionSelect name="action" label={t("ndrAction")} t={t} />
              <div className="space-y-1.5">
                <Label htmlFor="ndr-phone">{t("ndrPhone")}</Label>
                <Input id="ndr-phone" name="phone" className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ndr-addr">{t("ndrAddress")}</Label>
                <Input id="ndr-addr" name="addressLine" className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ndr-note">{t("ndrNote")}</Label>
                <Textarea id="ndr-note" name="note" className="min-h-11" />
              </div>
              <Button type="submit" className="min-h-11 w-full">{t("ndrAction")}</Button>
            </fieldset>
          </ErrorForm>
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">{t(`ndrStatus.${ndrCase.status}`)}</p>
        )}
      </SheetContent>
    </Sheet>
  );
}

function NdrActionSelect({ name, label, t }: { name: string; label: string; t: ReturnType<typeof useTranslations> }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="ndr-action">{label}</Label>
      <NativeSelect id="ndr-action" name={name} className="min-h-11" defaultValue="reattempt">
        <option value="reattempt">{t("ndrReattempt")}</option>
        <option value="update_contact">{t("ndrUpdateContact")}</option>
        <option value="confirm_rto">{t("ndrConfirmRto")}</option>
      </NativeSelect>
    </div>
  );
}