"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { deleteDealAction, saveDealAction } from "@/app/(dashboard)/crm/actions";
import { ActivityPanel } from "@/components/crm/activity-panel";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActivityDto, DealDto, QuoteListItem } from "@/lib/crm/dto";
import { DEAL_STAGES } from "@/lib/crm/schemas";
import type { ActionFailure } from "@/lib/db/errors";
import { formatMoney } from "@/lib/format";

function stageLabel(t: ReturnType<typeof useTranslations<"crm">>, stage: string): string {
  switch (stage) {
    case "qualification":
      return t("stageQualification");
    case "proposal":
      return t("stageProposal");
    case "negotiation":
      return t("stageNegotiation");
    case "won":
      return t("stageWon");
    case "lost":
      return t("stageLost");
    default:
      return stage;
  }
}

export function DealDrawer({
  mode,
  deal,
  leads,
  accounts,
  assignees,
  quotes,
  activities,
  canManage,
  canAssign,
  timeZone,
  historySlot,
  onClose,
  presetStage,
}: {
  presetStage: string | null;
  mode: "create" | "edit";
  deal: DealDto | null;
  leads: { id: string; title: string }[];
  accounts: { id: string; name: string }[];
  assignees: { userId: string; name: string }[];
  quotes: QuoteListItem[];
  activities: ActivityDto[];
  canManage: boolean;
  canAssign: boolean;
  timeZone: string;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("crm");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState(presetStage ?? deal?.stage ?? "qualification");
  const [confirmDelete, setConfirmDelete] = useState(false);

  function fail(result: ActionFailure) {
    const extra = Object.values(result.fieldErrors ?? {})
      .flat()
      .filter((code): code is string => Boolean(code))
      .map((code) => (code === "required" ? t("validationRequired") : code))
      .join(" ");
    setError(extra || message(result));
    reportError(result);
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle>{mode === "create" ? t("createDeal") : deal?.name}</SheetTitle>
          <SheetDescription>{deal ? stageLabel(t, deal.stage) : t("drawerDeal")}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-4">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const fd = new FormData(event.currentTarget);
              startTransition(async () => {
                const result = await saveDealAction({
                  id: deal?.id,
                  expectedUpdatedAt: deal?.updatedAt,
                  name: String(fd.get("name") ?? ""),
                  stage: stage as (typeof DEAL_STAGES)[number],
                  amount: String(fd.get("amount") ?? ""),
                  currency: String(fd.get("currency") ?? "") || undefined,
                  expectedCloseDate: String(fd.get("expectedCloseDate") ?? "") || null,
                  notes: String(fd.get("notes") ?? ""),
                  lostReason: String(fd.get("lostReason") ?? ""),
                  leadId: String(fd.get("leadId") ?? "") || null,
                  b2bAccountId: String(fd.get("b2bAccountId") ?? "") || null,
                  assignedUserId: canAssign ? String(fd.get("assignedUserId") ?? "") || null : null,
                });
                if (!result.ok) {
                  fail(result);
                  return;
                }
                setError(null);
                if (mode === "create") router.push(`/crm/deals?deal=${result.data.id}`, { scroll: false });
                router.refresh();
              });
            }}
          >
            <fieldset className="space-y-3" disabled={pending || !canManage}>
              <div className="space-y-1.5">
                <Label htmlFor="deal-name">{t("dealName")}</Label>
                <Input id="deal-name" name="name" required maxLength={200} defaultValue={deal?.name ?? ""} className="min-h-11" />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="deal-stage">{t("stage")}</Label>
                  <NativeSelect id="deal-stage" className="min-h-11" value={stage} onChange={(event) => setStage(event.target.value)}>
                    {DEAL_STAGES.map((item) => (
                      <option key={item} value={item}>
                        {stageLabel(t, item)}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="deal-amount">{t("amount")}</Label>
                  <Input id="deal-amount" name="amount" inputMode="decimal" defaultValue={deal?.amount ?? ""} className="min-h-11 tabular-nums" />
                </div>
              </div>
              {stage === "lost" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="deal-lost">{t("lostReason")}</Label>
                  <Input id="deal-lost" name="lostReason" required maxLength={300} defaultValue={deal?.lostReason ?? ""} className="min-h-11" />
                </div>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="deal-currency">{t("currency")}</Label>
                  <Input id="deal-currency" name="currency" maxLength={3} defaultValue={deal?.currency ?? ""} className="min-h-11 font-mono uppercase tabular-nums" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="deal-close">{t("expectedClose")}</Label>
                  <Input id="deal-close" name="expectedCloseDate" type="date" defaultValue={deal?.expectedCloseDate ?? ""} className="min-h-11 tabular-nums" />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="deal-lead">{t("kindLead")}</Label>
                <NativeSelect id="deal-lead" name="leadId" className="min-h-11" defaultValue={deal?.leadId ?? ""}>
                  <option value="">{t("unassigned")}</option>
                  {leads.map((lead) => (
                    <option key={lead.id} value={lead.id}>
                      {lead.title}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="deal-account">{t("kindB2b")}</Label>
                <NativeSelect id="deal-account" name="b2bAccountId" className="min-h-11" defaultValue={deal?.b2bAccountId ?? ""}>
                  <option value="">{t("unassigned")}</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              {canAssign ? (
                <div className="space-y-1.5">
                  <Label htmlFor="deal-owner">{t("assignee")}</Label>
                  <NativeSelect id="deal-owner" name="assignedUserId" className="min-h-11" defaultValue={deal?.assignedUserId ?? ""}>
                    <option value="">{t("unassigned")}</option>
                    {assignees.map((person) => (
                      <option key={person.userId} value={person.userId}>
                        {person.name}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="deal-notes">{t("notes")}</Label>
                <Textarea id="deal-notes" name="notes" maxLength={4000} defaultValue={deal?.notes ?? ""} />
              </div>
              {canManage ? (
                <Button type="submit" className="min-h-11 cursor-pointer">
                  {pending ? tCommon("saving") : t("saveDeal")}
                </Button>
              ) : null}
            </fieldset>
          </form>
          {deal && canManage ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 cursor-pointer"
              disabled={pending}
              onClick={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                startTransition(async () => {
                  const result = await deleteDealAction({ id: deal.id, expectedUpdatedAt: deal.updatedAt });
                  if (!result.ok) {
                    fail(result);
                    return;
                  }
                  onClose();
                  router.refresh();
                });
              }}
            >
              {confirmDelete ? t("confirmDelete") : t("delete")}
            </Button>
          ) : null}
          {deal ? (
            <section className="space-y-2" aria-label={t("linkedQuotes")}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{t("linkedQuotes")}</h3>
                {canManage ? (
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" asChild>
                    <Link href={`/quotations?new=1&dealId=${deal.id}${deal.leadId ? `&leadId=${deal.leadId}` : ""}${deal.b2bAccountId ? `&accountId=${deal.b2bAccountId}` : ""}`}>
                      {t("newQuote")}
                    </Link>
                  </Button>
                ) : null}
              </div>
              {quotes.length === 0 ? <p className="text-sm text-muted-foreground">{t("noLinkedQuotes")}</p> : null}
              <ul className="space-y-2">
                {quotes.map((quote) => (
                  <li key={quote.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
                    <Link href={`/quotations?quotationId=${quote.id}`} className="font-mono tabular-nums underline-offset-2 hover:underline">
                      {quote.quoteNumber}
                    </Link>
                    <span className="tabular-nums">v{quote.revision}</span>
                    <span className="tabular-nums">{formatMoney(quote.grandTotal, quote.currency, locale)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {deal ? (
            <ActivityPanel
              activities={activities}
              leadId={deal.leadId}
              dealId={deal.id}
              b2bAccountId={deal.b2bAccountId}
              quotationId={null}
              canManage={canManage}
              timeZone={timeZone}
            />
          ) : null}
          {historySlot}
        </div>
      </SheetContent>
    </Sheet>
  );
}
