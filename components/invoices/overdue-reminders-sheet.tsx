"use client";

import { Mail, MessageCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { sendOverduePaymentReminderAction } from "@/app/(dashboard)/invoices/reminder-actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import type { OverdueInvoiceItem } from "@/lib/invoices/reminders";
import type { Page } from "@/lib/procurement/dto";

export type OverdueReminders = { list: Page<OverdueInvoiceItem>; query: string };

type Feedback = { tone: "error" | "success"; text: string; whatsapp?: string };
/** The server builds this link; anything else is never opened. */
const isWhatsappLink = (url: string) => url.startsWith("https://wa.me/");

export function OverdueRemindersSheet({ data, timeZone }: { data: OverdueReminders; timeZone: string }) {
  const t = useTranslations("reminders");
  const patch = useQueryPatch("/invoices");
  const { list, query } = data;
  return (
    <Sheet open onOpenChange={(next) => { if (!next) patch({ reminders: undefined, remindQ: undefined, remindPage: undefined }); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("hint")}</SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-4">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              patch({ remindQ: String(new FormData(e.currentTarget).get("remindQ") ?? "").trim() || undefined, remindPage: undefined });
            }}
          >
            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="remind-q">{t("search")}</Label>
              <Input id="remind-q" name="remindQ" key={query} defaultValue={query} maxLength={120} autoComplete="off" className="min-h-11" placeholder={t("searchHint")} />
            </div>
            <Button type="submit" variant="outline" className="min-h-11 cursor-pointer">{t("find")}</Button>
          </form>
          {list.rows.length === 0 ? <p className="text-sm text-muted-foreground">{t(query ? "emptySearch" : "empty")}</p> : (
            <ul className="space-y-3">
              {list.rows.map((item) => <ReminderItem key={item.invoiceId} item={item} timeZone={timeZone} />)}
            </ul>
          )}
          <Pager
            page={list.page}
            pageSize={list.pageSize}
            total={list.totalRows}
            previous={t("prev")}
            next={t("nextPage")}
            summary={t("resultCount", { from: list.totalRows === 0 ? 0 : (list.page - 1) * list.pageSize + 1, to: Math.min(list.page * list.pageSize, list.totalRows), total: list.totalRows })}
            onPage={(page) => patch({ remindPage: String(page) })}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function ReminderItem({ item, timeZone }: { item: OverdueInvoiceItem; timeZone: string }) {
  const t = useTranslations("reminders");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const call = useActionCall((text) => setFeedback({ tone: "error", text }));
  // One key per channel, kept only while the answer is unknown: a repeat then reports the first send.
  const keys = useRef({ email: newIdempotencyKey(), whatsapp_link: newIdempotencyKey() });
  const number = item.invoiceNumber;

  function send(channel: "email" | "whatsapp_link") {
    setFeedback(null);
    startTransition(async () => {
      const res = await call(() => sendOverduePaymentReminderAction(item.invoiceId, channel, keys.current[channel]));
      if (!res) return;
      keys.current[channel] = newIdempotencyKey();
      if (!res.ok) {
        setFeedback({ tone: "error", text: message(res) });
        // Usually this list is out of date: a colleague sent one, or the buyer paid.
        router.refresh();
        return;
      }
      if (res.data.channel === "whatsapp_link") {
        const { url, hasNumber } = res.data;
        if (isWhatsappLink(url)) window.open(url, "_blank", "noopener,noreferrer");
        setFeedback({ tone: "success", text: [t("whatsappReady", { number }), hasNumber ? null : t("whatsappNoNumber")].filter(Boolean).join(" "), whatsapp: isWhatsappLink(url) ? url : undefined });
      } else {
        setFeedback({ tone: "success", text: res.data.replayed ? t("replayed") : t(res.data.status === "stubbed" ? "stubbed" : "sent", { number }) });
      }
      router.refresh();
    });
  }

  return (
    <li className="space-y-3 rounded-md border p-3 text-sm" aria-label={number}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="break-all font-mono tabular-nums">{number}</p>
          <p className="text-muted-foreground">{item.buyerName ?? "—"}</p>
        </div>
        <StatusBadge tone="warning" className="tabular-nums">{t("daysOverdue", { days: item.daysOverdue })}</StatusBadge>
      </div>
      <dl className="space-y-1 tabular-nums">
        <div className="flex justify-between gap-3 font-medium"><dt>{t("outstanding")}</dt><dd>{formatMoney(item.balanceDue, item.currency, locale)}</dd></div>
        <div className="flex justify-between gap-3 text-muted-foreground"><dt>{t("due")}</dt><dd>{formatDate(item.dueDate, locale, "UTC")}</dd></div>
      </dl>
      <p id={`remind-${item.invoiceId}`} className="text-xs tabular-nums text-muted-foreground">
        {item.lastEmailAt ? t("last", { count: item.emailsSent, date: formatDateTime(item.lastEmailAt, locale, timeZone) }) : t("none")}
        {item.nextEmailAt ? <span className="block">{t("next", { date: formatDateTime(item.nextEmailAt, locale, timeZone) })}</span> : null}
        {item.buyerEmail ? null : <span className="block">{t("noEmail")}</span>}
      </p>
      {feedback ? (
        <Alert variant={feedback.tone === "error" ? "destructive" : "success"} className="space-y-2 tabular-nums">
          <p>{feedback.text}</p>
          {feedback.whatsapp ? <a className="inline-flex min-h-11 items-center underline" href={feedback.whatsapp} target="_blank" rel="noopener noreferrer">{t("openWhatsapp")}</a> : null}
        </Alert>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending || !item.buyerEmail || item.nextEmailAt !== null} aria-describedby={`remind-${item.invoiceId}`} aria-label={t("sendEmailFor", { number })} onClick={() => send("email")}>
          <Mail className="size-4" aria-hidden="true" />
          {t("sendEmail")}
        </Button>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} aria-label={t("whatsappFor", { number })} onClick={() => send("whatsapp_link")}>
          <MessageCircle className="size-4" aria-hidden="true" />
          {t("whatsapp")}
        </Button>
      </div>
    </li>
  );
}
