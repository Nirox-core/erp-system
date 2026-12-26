"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { updateMarketplaceClaimAction } from "@/app/(dashboard)/returns/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { formatDate, formatMoney } from "@/lib/format";
import { plainQuantity } from "@/lib/inventory/batch-rows";
import type { ClaimDto } from "@/lib/returns/dto";
import { CLAIM_NEXT, type ClaimStatus } from "@/lib/returns/schemas";

import { ClaimStatusBadge } from "./return-badges";
import { useMoneyFieldMessages, useReturnsMessage } from "./use-returns-message";

export function ClaimSection({ claim, canManage, timeZone, onSaved }: { claim: ClaimDto; canManage: boolean; timeZone: string; onSaved: (notice: string) => void }) {
  const t = useTranslations("returns.claim");
  const locale = useLocale();
  const rows: [string, React.ReactNode][] = [
    [t("reference"), claim.claimReference ? <span key="r" className="break-all font-mono">{claim.claimReference}</span> : "—"],
    [t("claimed"), formatMoney(claim.claimedAmount, claim.currency, locale)],
    ...(claim.reimbursedAmount === null ? [] : [[t("reimbursed"), formatMoney(claim.reimbursedAmount, claim.currency, locale)] as [string, string]]),
    ...(claim.submittedAt ? [[t("submitted"), formatDate(claim.submittedAt, locale, timeZone)] as [string, string]] : []),
    [t("updated"), formatDate(claim.updatedAt, locale, timeZone)],
  ];
  return (
    <section aria-label={t("title")} className="space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <ClaimStatusBadge status={claim.status} />
      </div>
      <dl className="space-y-1 text-sm tabular-nums">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3"><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 text-right">{value}</dd></div>
        ))}
      </dl>
      {claim.evidenceNotes ? <p className="whitespace-pre-wrap break-words text-sm"><span className="text-muted-foreground">{t("evidence")}: </span>{claim.evidenceNotes}</p> : null}
      {/* Keyed by version: after every save the form starts from what is stored. */}
      {canManage && CLAIM_NEXT[claim.status].length > 0 ? <ClaimForm key={claim.updatedAt} claim={claim} onSaved={onSaved} /> : null}
    </section>
  );
}

function ClaimForm({ claim, onSaved }: { claim: ClaimDto; onSaved: (notice: string) => void }) {
  const t = useTranslations("returns.claim");
  const tReturns = useTranslations("returns");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const message = useReturnsMessage();
  const fieldMessages = useFieldMessages();
  const moneyMessages = useMoneyFieldMessages();
  const [pending, startTransition] = useTransition();
  const [status, setStatus] = useState<ClaimStatus | "">("");
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
  const call = useActionCall(setError);
  const key = useRef(newIdempotencyKey());
  const claimed = plainQuantity(claim.claimedAmount);
  // Fixed once the marketplace is looking at it.
  const amountOpen = claim.status === "draft" || claim.status === "submitted";

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const text = (name: string) => String(fd.get(name) ?? "").trim();
    const reference = text("claimReference");
    // Only what changed is sent; the server keeps the rest.
    const changes = {
      ...(status && { status }),
      ...(reference && reference !== (claim.claimReference ?? "") && { claimReference: reference }),
      ...(amountOpen && text("claimedAmount") !== claimed && { claimedAmount: text("claimedAmount") }),
      ...(status === "reimbursed" && { reimbursedAmount: text("reimbursedAmount") }),
      ...(text("evidenceNotes") !== (claim.evidenceNotes ?? "") && { evidenceNotes: text("evidenceNotes") }),
    };
    setFieldErrors({});
    if (Object.keys(changes).length === 0) return setError(t("noChange"));
    setError(null);
    startTransition(async () => {
      const res = await call(() => updateMarketplaceClaimAction({ claimId: claim.id, expectedUpdatedAt: claim.updatedAt, ...changes, idempotencyKey: key.current }));
      if (!res) return;
      if (!res.ok) {
        setError(message(res));
        setFieldErrors(res.fieldErrors ?? {});
        if (res.error === "stale") router.refresh();
        return;
      }
      key.current = newIdempotencyKey();
      onSaved(t("saved"));
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} noValidate aria-label={t("formTitle")} className="space-y-3 border-t pt-3">
      <h4 className="text-sm font-medium">{t("formTitle")}</h4>
      <p className="text-xs text-muted-foreground">{t("final")}</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="claim-status">{t("nextStatus")}</Label>
            <NativeSelect id="claim-status" className="min-h-11" value={status} onChange={(e) => setStatus(e.target.value as ClaimStatus | "")}>
              <option value="">{t("keepStatus", { status: t(`status.${claim.status}`) })}</option>
              {CLAIM_NEXT[claim.status].map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="claim-ref">{t("reference")}</Label>
            <Input id="claim-ref" name="claimReference" defaultValue={claim.claimReference ?? ""} maxLength={80} autoComplete="off" className="min-h-11 font-mono tabular-nums" aria-invalid={Boolean(fieldErrors.claimReference)} aria-describedby="claim-ref-error" />
            <FieldError id="claim-ref-error" messages={fieldMessages(fieldErrors.claimReference)} />
          </div>
          {amountOpen ? (
            <div className="space-y-1.5">
              <Label htmlFor="claim-amount">{t("claimedAmount", { currency: claim.currency })}</Label>
              <Input id="claim-amount" name="claimedAmount" defaultValue={claimed} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-invalid={Boolean(fieldErrors.claimedAmount)} aria-describedby="claim-amount-error" />
              <FieldError id="claim-amount-error" messages={fieldErrors.claimedAmount?.includes("invalid") ? [tReturns("claimRange")] : moneyMessages(fieldErrors.claimedAmount)} />
            </div>
          ) : null}
          {status === "reimbursed" ? (
            <div className="space-y-1.5">
              <Label htmlFor="claim-reimbursed">{t("reimbursedAmount", { currency: claim.currency })}</Label>
              <Input id="claim-reimbursed" name="reimbursedAmount" inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-invalid={Boolean(fieldErrors.reimbursedAmount)} aria-describedby="claim-reimbursed-hint claim-reimbursed-error" />
              <p id="claim-reimbursed-hint" className="text-xs text-muted-foreground">{t("reimbursedHint")}</p>
              <FieldError id="claim-reimbursed-error" messages={fieldErrors.reimbursedAmount?.includes("invalid") ? [tReturns("reimbursedRange")] : moneyMessages(fieldErrors.reimbursedAmount)} />
            </div>
          ) : null}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="claim-evidence">{t("evidence")}</Label>
          <Textarea id="claim-evidence" name="evidenceNotes" aria-invalid={Boolean(fieldErrors.evidenceNotes)} aria-describedby="claim-evidence-error" defaultValue={claim.evidenceNotes ?? ""} rows={3} maxLength={2000} />
          <FieldError id="claim-evidence-error" messages={fieldMessages(fieldErrors.evidenceNotes)} />
        </div>
        <Button type="submit" className="min-h-11 w-full cursor-pointer">{pending ? tCommon("saving") : t("submit")}</Button>
      </fieldset>
    </form>
  );
}
