"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { assignB2bAccountAction, deleteLeadAction, saveContactAction, saveLeadAction } from "@/app/(dashboard)/crm/actions";
import { ActivityPanel } from "@/components/crm/activity-panel";
import type { PartySnapshot } from "@/components/crm/directory-model";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { QuoteStatusBadges } from "@/components/quotations/quote-status";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { Customer360, PriceListDto } from "@/lib/crm/dto";
import { isExpiring } from "@/components/quotations/quote-status";
import { contactSaveSchema, LEAD_STATUSES, leadSaveSchema } from "@/lib/crm/schemas";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDateTime, formatMoney } from "@/lib/format";
import { orderStatusTone } from "@/components/status-badge";

const SOURCES = ["whatsapp", "walk_in", "phone", "website", "referral", "trade_show"] as const;

function leadStatusLabel(t: ReturnType<typeof useTranslations<"crm">>, status: string): string {
  switch (status) {
    case "new":
      return t("leadNew");
    case "contacted":
      return t("leadContacted");
    case "qualified":
      return t("leadQualified");
    case "unqualified":
      return t("leadUnqualified");
    case "converted":
      return t("leadConverted");
    case "lost":
      return t("leadLost");
    default:
      return status;
  }
}

function sourceLabel(t: ReturnType<typeof useTranslations<"crm">>, source: string): string {
  switch (source) {
    case "whatsapp":
      return t("sourceWhatsapp");
    case "walk_in":
      return t("sourceWalkIn");
    case "phone":
      return t("sourcePhone");
    case "website":
      return t("sourceWebsite");
    case "referral":
      return t("sourceReferral");
    case "trade_show":
      return t("sourceTradeShow");
    default:
      return source;
  }
}

function whatsAppHref(phone: string): string | null {
  const digits = phone.replace(/[^\d]/g, "");
  return digits.length >= 8 ? `https://wa.me/${digits}` : null;
}

function quoteStatusLabel(t: ReturnType<typeof useTranslations<"quotations">>, status: string): string {
  switch (status) {
    case "draft":
      return t("status.draft");
    case "pending_margin_approval":
      return t("status.pending_margin_approval");
    case "approved":
      return t("status.approved");
    case "sent":
      return t("status.sent");
    case "revision_requested":
      return t("status.revision_requested");
    case "accepted":
      return t("status.accepted");
    case "converted":
      return t("status.converted");
    case "cancelled":
      return t("status.cancelled");
    default:
      return status;
  }
}

export function Customer360Drawer({
  mode,
  profile,
  party,
  priceLists,
  canManage,
  nowMs,
  timeZone,
  historySlot,
  onClose,
  assignees,
  canAssign,
}: {
  mode: "create" | "profile" | "party";
  assignees: { userId: string; name: string }[];
  canAssign: boolean;
  profile: Customer360 | null;
  party: PartySnapshot | null;
  priceLists: Pick<PriceListDto, "id" | "name" | "currency">[];
  canManage: boolean;
  nowMs: number;
  timeZone: string;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("crm");
  const tQuote = useTranslations("quotations");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "crm-lead" });
  const contactFields = useFormErrors({ groupKey: "crm-contact" });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const lead = profile?.lead ?? null;
  const account = profile?.account ?? null;
  const title = mode === "create" ? t("createLead") : mode === "party" ? (party?.name ?? t("drawerParty")) : (account?.name ?? lead?.title ?? t("drawerCustomer"));
  const quoteHref = `/quotations?new=1${lead ? `&leadId=${lead.id}` : ""}${account ? `&accountId=${account.id}` : ""}`;

  const fail = (result: ActionFailure) => {
    setError(message(result));
    reportError(result);
  };

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <SheetHeader className="shrink-0 space-y-1 border-b px-6 py-4 pr-14">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>
            {mode === "party" ? t("partyHint") : account?.legalName || lead?.companyName || t("drawerCustomer")}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-4">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {!canManage ? <Alert>{t("readOnly")}</Alert> : null}

          {mode === "party" && party ? (
            <div className="space-y-3">
              <ul className="space-y-2">
                {party.orders.map((order) => (
                  <li key={order.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
                    <Link href={`/orders?orderId=${order.id}`} className="min-h-11 font-mono tabular-nums underline-offset-2 hover:underline">
                      {order.orderNumber ?? order.id.slice(0, 8)}
                    </Link>
                    <span className="tabular-nums">{formatMoney(order.grandTotal, order.currency, locale)}</span>
                    <time className="tabular-nums text-muted-foreground" dateTime={order.placedAt}>
                      {formatDateTime(order.placedAt, locale, timeZone)}
                    </time>
                  </li>
                ))}
              </ul>
              {canManage ? (
                <Button
                  type="button"
                  className="min-h-11 cursor-pointer"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      const result = await saveLeadAction({
                        title: party.name,
                        source: party.kind === "walk_in" ? "walk_in" : "website",
                        status: "new",
                      });
                      if (!result.ok) {
                        fail(result);
                        return;
                      }
                      router.push(`/crm?lead=${result.data.id}`, { scroll: false });
                      router.refresh();
                    })
                  }
                >
                  {t("saveAsLead")}
                </Button>
              ) : null}
            </div>
          ) : null}

          {mode !== "party" ? (
            <ErrorForm form={fields}
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                const fd = new FormData(event.currentTarget);
                const input = {
                  id: lead?.id,
                  expectedUpdatedAt: lead?.updatedAt,
                  title: String(fd.get("title") ?? ""),
                  companyName: String(fd.get("companyName") ?? ""),
                  status: String(fd.get("status") ?? "new") as (typeof LEAD_STATUSES)[number],
                  source: String(fd.get("source") ?? ""),
                  notes: String(fd.get("notes") ?? ""),
                  b2bAccountId: account?.id ?? lead?.b2bAccountId ?? null,
                  priceListId: String(fd.get("priceListId") ?? "") || null,
                  assignedUserId: canAssign ? String(fd.get("assignedUserId") ?? "") || null : lead?.assignedUserId ?? null,
                };
                if (!fields.validate(leadSaveSchema, input)) return;
                startTransition(async () => {
                  const result = await saveLeadAction(input);
                  if (!result.ok) {
                    setError(fields.report(result));
                    return;
                  }
                  setError(null);
                  fields.saved();
                  if (!lead) router.push(`/crm?lead=${result.data.id}`, { scroll: false });
                  router.refresh();
                });
              }}
            >
              <fieldset className="space-y-3" disabled={pending || !canManage}>
                <legend className="text-sm font-medium">{t("leadLegend")}</legend>
                <div className="space-y-1.5">
                  <Label htmlFor="lead-title">{t("leadTitle")}</Label>
                  <Input id="lead-title" name="title" required maxLength={200} defaultValue={lead?.title ?? ""} className="min-h-11" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lead-company">{t("company")}</Label>
                  <Input id="lead-company" name="companyName" maxLength={200} defaultValue={lead?.companyName ?? ""} className="min-h-11" />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="lead-status">{t("status")}</Label>
                    <NativeSelect id="lead-status" name="status" className="min-h-11" defaultValue={lead?.status ?? "new"}>
                      {LEAD_STATUSES.map((status) => (
                        <option key={status} value={status}>
                          {leadStatusLabel(t, status)}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="lead-source">{t("source")}</Label>
                    <NativeSelect id="lead-source" name="source" className="min-h-11" defaultValue={lead?.source ?? ""}>
                      <option value="">{t("unassigned")}</option>
                      {lead?.source && !(SOURCES as readonly string[]).includes(lead.source) ? (
                        <option value={lead.source}>{lead.source}</option>
                      ) : null}
                      {SOURCES.map((source) => (
                        <option key={source} value={source}>
                          {sourceLabel(t, source)}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lead-list">{t("priceList")}</Label>
                  <NativeSelect id="lead-list" name="priceListId" className="min-h-11" defaultValue={lead?.priceListId ?? ""}>
                    <option value="">{t("unassigned")}</option>
                    {priceLists.map((list) => (
                      <option key={list.id} value={list.id}>
                        {list.name} ({list.currency})
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                {canAssign ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="lead-owner">{t("colAssignee")}</Label>
                    <NativeSelect id="lead-owner" name="assignedUserId" className="min-h-11" defaultValue={lead?.assignedUserId ?? ""}>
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
                  <Label htmlFor="lead-notes">{t("notes")}</Label>
                  <Textarea id="lead-notes" name="notes" maxLength={4000} defaultValue={lead?.notes ?? ""} />
                </div>
                {canManage ? (
                  <Button type="submit" className="min-h-11 cursor-pointer">
                    {pending ? tCommon("saving") : tCommon("save")}
                  </Button>
                ) : null}
              </fieldset>
            </ErrorForm>
          ) : null}

          {account && canAssign ? (
            <div className="space-y-1.5">
              <Label htmlFor="account-owner">{t("accountOwner")}</Label>
              <NativeSelect
                id="account-owner"
                className="min-h-11"
                disabled={pending}
                value={account.assignedUserId ?? ""}
                onChange={(event) => {
                  const assignedUserId = event.target.value || null;
                  startTransition(async () => {
                    const result = await assignB2bAccountAction({
                      accountId: account.id,
                      expectedUpdatedAt: account.updatedAt,
                      priceListId: account.priceListId,
                      assignedUserId,
                    });
                    if (!result.ok) {
                      fail(result);
                      return;
                    }
                    setError(null);
                    router.refresh();
                  });
                }}
              >
                <option value="">{t("unassigned")}</option>
                {assignees.map((person) => (
                  <option key={person.userId} value={person.userId}>
                    {person.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}

          {lead && canManage ? (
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
                  const result = await deleteLeadAction({ id: lead.id, expectedUpdatedAt: lead.updatedAt });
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

          {account ? (
            <section className="space-y-2 rounded-md border p-3 text-sm">
              <h3 className="font-medium">{account.name}</h3>
              {account.taxId ? (
                <p>
                  {t("taxId")} <span className="font-mono tabular-nums">{account.taxId}</span>
                </p>
              ) : null}
              {account.email ? (
                <p>
                  <a className="underline-offset-2 hover:underline" href={`mailto:${account.email}`}>
                    {account.email}
                  </a>
                </p>
              ) : null}
              {account.phone ? (
                <p className="flex flex-wrap gap-3">
                  <span className="tabular-nums">{account.phone}</span>
                  {whatsAppHref(account.phone) ? (
                    <a className="underline-offset-2 hover:underline" href={whatsAppHref(account.phone) ?? undefined} target="_blank" rel="noreferrer">
                      {t("whatsapp")}
                    </a>
                  ) : null}
                </p>
              ) : null}
              {account.priceListName ? <p>{account.priceListName}</p> : null}
            </section>
          ) : null}

          {profile?.credit ? (
            <section className="space-y-1 rounded-md border p-3 text-sm" aria-label={t("creditTitle")}>
              <h3 className="font-medium">{t("creditTitle")}</h3>
              <p className="flex justify-between gap-3 tabular-nums">
                <span>{t("creditLimit")}</span>
                <span>{formatMoney(profile.credit.creditLimit, profile.credit.currency, locale)}</span>
              </p>
              <p className="flex justify-between gap-3 tabular-nums">
                <span>{t("outstanding")}</span>
                <span>{formatMoney(profile.credit.outstanding, profile.credit.currency, locale)}</span>
              </p>
              <p className="flex justify-between gap-3 tabular-nums">
                <span>{t("overdue")}</span>
                <span>{formatMoney(profile.credit.overdue, profile.credit.currency, locale)}</span>
              </p>
              {profile.credit.creditHold ? <StatusBadge tone="danger">{t("creditHold")}</StatusBadge> : null}
            </section>
          ) : null}

          {profile ? (
            <section className="space-y-3" aria-label={t("contacts")}>
              <h3 className="text-sm font-medium">{t("contacts")}</h3>
              {profile.contacts.length === 0 ? <p className="text-sm text-muted-foreground">{t("noContacts")}</p> : null}
              <ul className="space-y-2">
                {profile.contacts.map((contact) => {
                  const wa = contact.phone ? whatsAppHref(contact.phone) : null;
                  return (
                    <li key={contact.id} className="rounded-md border p-3 text-sm">
                      <p className="font-medium">
                        {contact.fullName}
                        {contact.isPrimary ? <span className="ml-2 text-xs text-muted-foreground">{t("contactPrimary")}</span> : null}
                      </p>
                      {contact.jobTitle ? <p className="text-muted-foreground">{contact.jobTitle}</p> : null}
                      {contact.email ? (
                        <a className="underline-offset-2 hover:underline" href={`mailto:${contact.email}`}>
                          {contact.email}
                        </a>
                      ) : null}
                      {contact.phone ? (
                        <p className="flex flex-wrap gap-3">
                          <span className="tabular-nums">{contact.phone}</span>
                          {wa ? (
                            <a className="underline-offset-2 hover:underline" href={wa} target="_blank" rel="noreferrer">
                              {t("whatsapp")}
                            </a>
                          ) : null}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {canManage && (lead || account) ? (
                <ErrorForm form={contactFields}
                  className="space-y-3 rounded-md border p-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = event.currentTarget;
                    const fd = new FormData(event.currentTarget);
                    const input = {
                      leadId: lead?.id ?? null,
                      b2bAccountId: account?.id ?? null,
                      fullName: String(fd.get("fullName") ?? ""),
                      email: String(fd.get("email") ?? "") || null,
                      phone: String(fd.get("phone") ?? "") || null,
                      jobTitle: String(fd.get("jobTitle") ?? ""),
                      isPrimary: fd.get("isPrimary") === "on",
                    };
                    if (!contactFields.validate(contactSaveSchema, input)) return;
                    startTransition(async () => {
                      const result = await saveContactAction(input);
                      if (!result.ok) {
                        setError(contactFields.report(result));
                        return;
                      }
                      setError(null);
                      form.reset();
                      contactFields.saved();
                      router.refresh();
                    });
                  }}
                >
                  <fieldset className="grid gap-3 sm:grid-cols-2" disabled={pending}>
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="contact-name">{t("contactName")}</Label>
                      <Input id="contact-name" name="fullName" required maxLength={200} className="min-h-11" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="contact-email">{t("contactEmail")}</Label>
                      <Input id="contact-email" name="email" type="email" maxLength={254} className="min-h-11" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="contact-phone">{t("contactPhone")}</Label>
                      <Input id="contact-phone" name="phone" maxLength={24} className="min-h-11 tabular-nums" />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="contact-job">{t("contactJob")}</Label>
                      <Input id="contact-job" name="jobTitle" maxLength={120} className="min-h-11" />
                    </div>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                      <input type="checkbox" name="isPrimary" className="size-4" />
                      {t("contactPrimary")}
                    </label>
                    <Button type="submit" className="min-h-11 cursor-pointer sm:col-span-2">
                      {t("addContact")}
                    </Button>
                  </fieldset>
                </ErrorForm>
              ) : null}
            </section>
          ) : null}

          {profile ? (
            <>
              <RecordList
                title={t("quotesTitle")}
                empty={t("noRows")}
                rows={profile.quotations.map((quote) => ({
                  id: quote.id,
                  href: `/quotations?quotationId=${quote.id}`,
                  label: quote.quoteNumber,
                  extra: (
                    <QuoteStatusBadges
                      status={quote.status}
                      expired={quote.expired}
                      expiring={isExpiring(quote.expiresAt, quote.expired, nowMs, quote.status)}
                      pending={quote.requiresMarginApproval}
                      statusLabel={quoteStatusLabel(tQuote, quote.status)}
                      expiredLabel={tQuote("expired")}
                      expiringLabel={tQuote("expiring")}
                      pendingLabel={tQuote("pendingApproval")}
                    />
                  ),
                  amount: formatMoney(quote.grandTotal, quote.currency, locale),
                }))}
              />
              <RecordList
                title={t("ordersTitle")}
                empty={t("noRows")}
                rows={profile.orders.map((order) => ({
                  id: order.id,
                  href: `/orders?orderId=${order.id}`,
                  label: order.orderNumber ?? order.id.slice(0, 8),
                  extra: <StatusBadge tone={orderStatusTone(order.status)}>{order.status}</StatusBadge>,
                  amount: formatMoney(order.grandTotal, order.currency, locale),
                }))}
              />
              <RecordList
                title={t("dealsTitle")}
                empty={t("noRows")}
                rows={profile.deals.map((deal) => ({
                  id: deal.id,
                  href: `/crm/deals?deal=${deal.id}`,
                  label: deal.name,
                  extra: <span className="text-muted-foreground">{deal.stage}</span>,
                  amount: formatMoney(deal.amount, deal.currency, locale),
                }))}
              />
              {canManage && (lead || account) ? (
                <Button type="button" className="min-h-11 cursor-pointer" asChild>
                  <Link href={quoteHref}>{t("newQuote")}</Link>
                </Button>
              ) : null}
              <ActivityPanel
                activities={profile.activities}
                leadId={lead?.id ?? null}
                dealId={null}
                b2bAccountId={account?.id ?? null}
                quotationId={null}
                canManage={canManage}
                timeZone={timeZone}
              />
            </>
          ) : null}
          {historySlot}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RecordList({
  title,
  empty,
  rows,
}: {
  title: string;
  empty: string;
  rows: { id: string; href: string; label: string; extra: React.ReactNode; amount: string }[];
}) {
  return (
    <section className="space-y-2" aria-label={title}>
      <h3 className="text-sm font-medium">{title}</h3>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : null}
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
            <Link href={row.href} className="min-h-11 font-mono tabular-nums underline-offset-2 hover:underline">
              {row.label}
            </Link>
            {row.extra}
            <span className="tabular-nums">{row.amount}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
