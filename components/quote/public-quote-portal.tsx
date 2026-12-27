"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { respondToQuoteAction } from "@/app/quote/[tenantSlug]/[token]/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { PublicQuoteDto } from "@/lib/crm/dto";
import { formatAddress, formatSupportContact } from "@/lib/orders/dto";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { accentStyle } from "@/lib/color";

/**
 * Buyer portal. Props are the public quote DTO only: no cost, margin, or internal notes.
 * `linkSecret` is the URL credential and is never rendered as text.
 */
export function PublicQuotePortal({
  quote,
  tenantSlug,
  linkSecret,
  pdfHref,
  timeZone,
}: {
  timeZone: string;
  quote: PublicQuoteDto;
  tenantSlug: string;
  linkSecret: string;
  pdfHref: string | null;
}) {
  const t = useTranslations("publicQuote");
  const locale = useLocale();
  if (quote.state === "expired") {
    return (
      <main className="mx-auto min-h-screen max-w-3xl bg-zinc-50 px-4 py-10 text-zinc-950 print:bg-white">
        <h1 className="text-2xl font-semibold tracking-tight">{t("expiredTitle")}</h1>
        <p className="mt-3 text-sm">
          {t("expiredBody", { number: quote.quoteNumber, date: formatDate(quote.expiresAt, locale, timeZone) })}
        </p>
        <p className="mt-6 text-sm text-zinc-600">{quote.seller.name}</p>
      </main>
    );
  }
  return (
    <QuoteDocument timeZone={timeZone} quote={quote} tenantSlug={tenantSlug} linkSecret={linkSecret} pdfHref={pdfHref} />
  );
}

function QuoteDocument({
  timeZone,
  quote,
  tenantSlug,
  linkSecret,
  pdfHref,
}: {
  timeZone: string;
  quote: Exclude<PublicQuoteDto, { state: "expired" }>;
  tenantSlug: string;
  linkSecret: string;
  pdfHref: string | null;
}) {
  const t = useTranslations("publicQuote");
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"accept" | "request_changes">("accept");
  const accent = accentStyle(quote.seller.accentColor);
  const sellerAddress = formatAddress(quote.seller.address);
  const sellerContact = formatSupportContact(quote.seller);

  function reasonText(reason: string): string {
    switch (reason) {
      case "expired":
        return t("expiredAction");
      case "closed":
        return t("closed");
      case "rate_limited":
        return t("rateLimited");
      case "invalid":
        return t("invalid");
      default:
        return t("unavailable");
    }
  }

  return (
    <main className="tenant-theme min-h-screen bg-zinc-50 text-zinc-950 print:bg-white" style={accent as React.CSSProperties}>
      <div className="mx-auto max-w-3xl px-4 py-8 sm:py-12">
        <header className="mb-8 flex flex-wrap items-start justify-between gap-4 border-b border-zinc-200 pb-6">
          <div className="space-y-2">
            {quote.seller.logoUrl ? (
              // Signed tenant logo. The name beside it is the accessible label.
              // eslint-disable-next-line @next/next/no-img-element
              <img src={quote.seller.logoUrl} alt="" className="h-12 w-auto object-contain" />
            ) : null}
            <p className="text-lg font-semibold">{quote.seller.name}</p>
            {quote.seller.legalName ? <p className="text-sm text-zinc-600">{quote.seller.legalName}</p> : null}
            {quote.seller.taxId ? (
              <p className="font-mono text-sm tabular-nums text-zinc-600">
                {t("sellerTax")} {quote.seller.taxId}
              </p>
            ) : null}
            {sellerAddress ? <p className="max-w-xs text-sm text-zinc-600">{sellerAddress}</p> : null}
            {sellerContact ? <p className="break-words text-sm tabular-nums text-zinc-600">{sellerContact}</p> : null}
          </div>
          <div className="text-right">
            <h1 className="font-mono text-2xl font-semibold tabular-nums">{quote.quoteNumber}</h1>
            <p className="text-sm tabular-nums text-zinc-600">{t("revision", { revision: quote.revision })}</p>
            {quote.expiresAt ? (
              <p className="text-sm tabular-nums text-zinc-600">
                {t("expires")} <time dateTime={quote.expiresAt}>{formatDate(quote.expiresAt, locale, timeZone)}</time>
              </p>
            ) : null}
          </div>
        </header>

        {quote.state === "accepted" ? (
          <Alert variant="success" className="mb-4">
            {t("accepted")}
            {quote.acceptedByName ? ` ${t("acceptedBy", { name: quote.acceptedByName })}` : ""}
          </Alert>
        ) : null}
        {quote.state === "revision_requested" ? (
          <Alert className="mb-4">
            {t("changesRequested")}
            {quote.buyerMessage ? <span className="mt-1 block">{quote.buyerMessage}</span> : null}
          </Alert>
        ) : null}
        {error ? <Alert variant="destructive" className="mb-4">{error}</Alert> : null}

        <section className="mb-6 grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <h2 className="font-medium">{t("buyer")}</h2>
            <p>{quote.buyer.name}</p>
            {quote.buyer.email ? <p>{quote.buyer.email}</p> : null}
            {quote.buyer.phone ? <p className="tabular-nums">{quote.buyer.phone}</p> : null}
            {quote.buyer.taxId ? <p className="font-mono tabular-nums">{quote.buyer.taxId}</p> : null}
          </div>
          <div>
            <h2 className="font-medium">{t("billTo")}</h2>
            <p>{formatAddress(quote.billingAddress) || "—"}</p>
            <h2 className="mt-3 font-medium">{t("shipTo")}</h2>
            <p>{formatAddress(quote.shippingAddress) || "—"}</p>
          </div>
        </section>

        {quote.buyerNotes ? <p className="mb-4 text-sm">{quote.buyerNotes}</p> : null}
        {quote.pricesIncludeTax ? <p className="mb-2 text-xs text-zinc-600">{t("pricesIncludeTax")}</p> : null}
        {quote.reverseCharge ? <p className="mb-4 text-xs text-zinc-600">{t("reverseCharge")}</p> : null}

        <div className="overflow-x-auto rounded-md border border-zinc-200 bg-white">
          <table className="w-full text-sm">
            <thead className="border-b border-zinc-200 text-left">
              <tr>
                <th className="px-3 py-2 font-medium">{t("description")}</th>
                <th className="px-3 py-2 font-medium">{t("qty")}</th>
                {quote.showMrp ? <th className="px-3 py-2 font-medium">{t("mrp")}</th> : null}
                <th className="px-3 py-2 font-medium">{t("price")}</th>
                <th className="px-3 py-2 font-medium">{t("tax")}</th>
                <th className="px-3 py-2 font-medium">{t("lineTotal")}</th>
              </tr>
            </thead>
            <tbody>
              {quote.lines.map((line) => (
                <tr key={line.lineNo} className="border-b border-zinc-100 align-top">
                  <td className="px-3 py-3">
                    <div className="flex gap-3">
                      {quote.showImages && line.imageUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={line.imageUrl} alt="" className="size-12 rounded-md border object-cover" />
                      ) : null}
                      <div>
                        <p>{line.description}</p>
                        {line.sku ? <p className="font-mono text-xs tabular-nums text-zinc-600">{line.sku}</p> : null}
                        {quote.taxRegime === "IN_GST" && line.hsnSac ? <p className="text-xs tabular-nums text-zinc-600">{t("hsnSac", { code: line.hsnSac })}</p> : null}
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-3 tabular-nums">{line.quantity}</td>
                  {quote.showMrp ? <td className="px-3 py-3 tabular-nums">{formatMoney(line.mrp, quote.currency, locale)}</td> : null}
                  <td className="px-3 py-3 tabular-nums">{formatMoney(line.unitPrice, quote.currency, locale)}</td>
                  <td className="px-3 py-3 tabular-nums">
                    <p>{formatMoney(line.taxAmount, quote.currency, locale)}</p>
                    <p className="text-xs text-zinc-600">{formatNumber(line.taxRate, locale)}%</p>
                  </td>
                  <td className="px-3 py-3 tabular-nums">{formatMoney(line.lineTotal, quote.currency, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="ml-auto mt-4 max-w-sm space-y-1 text-sm">
          <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(quote.subtotal, quote.currency, locale)}</span></p>
          <p className="flex justify-between tabular-nums"><span>{t("discount")}</span><span>{formatMoney(quote.discountTotal, quote.currency, locale)}</span></p>
          <p className="flex justify-between tabular-nums"><span>{t("taxTotal")}</span><span>{formatMoney(quote.taxTotal, quote.currency, locale)}</span></p>
          {quote.taxBreakdown.map((row) => (
            <p key={`${row.code}-${row.rate}`} className="flex justify-between pl-3 text-xs tabular-nums text-zinc-600">
              <span>{row.code} {row.rate}%</span>
              <span>{formatMoney(row.amount, quote.currency, locale)}</span>
            </p>
          ))}
          <p className="flex justify-between tabular-nums"><span>{t("rounding")}</span><span>{formatMoney(quote.roundingAdjustment, quote.currency, locale)}</span></p>
          <p className="flex justify-between border-t border-zinc-200 pt-2 text-base font-semibold tabular-nums">
            <span>{t("grandTotal")}</span>
            <span>{formatMoney(quote.grandTotal, quote.currency, locale)}</span>
          </p>
        </div>

        {quote.terms ? (
          <section className="mt-8 text-sm">
            <h2 className="font-medium">{t("terms")}</h2>
            <p className="mt-1 whitespace-pre-wrap text-zinc-700">{quote.terms}</p>
          </section>
        ) : null}

        <div className="mt-8 flex flex-wrap gap-2 print:hidden">
          {pdfHref ? (
            <a href={pdfHref} className="inline-flex min-h-11 cursor-pointer items-center rounded-md bg-zinc-950 px-4 text-sm text-white">
              {t("download")}
            </a>
          ) : null}
        </div>

        {quote.state === "open" ? (
          <form
            className="mt-6 space-y-3 rounded-md border border-zinc-200 bg-white p-4 print:hidden"
            onSubmit={(event) => {
              event.preventDefault();
              const fd = new FormData(event.currentTarget);
              const name = String(fd.get("name") ?? "").trim();
              const note = String(fd.get("message") ?? "").trim();
              if (!name) {
                setError(t("nameRequired"));
                return;
              }
              if (mode === "request_changes" && !note) {
                setError(t("messageRequired"));
                return;
              }
              startTransition(async () => {
                const result = await respondToQuoteAction({
                  tenantSlug,
                  token: linkSecret,
                  action: mode,
                  name,
                  message: note || null,
                });
                if (!result.ok) {
                  setError(result.field === "name" ? t("nameRequired") : result.field === "message" ? t("messageRequired") : reasonText(result.reason));
                  return;
                }
                setError(null);
                router.refresh();
              });
            }}
          >
            <fieldset className="space-y-3" disabled={pending}>
              <div className="flex flex-wrap gap-2">
                <Button type="button" className="min-h-11 cursor-pointer" variant={mode === "accept" ? "default" : "outline"} onClick={() => setMode("accept")}>
                  {t("accept")}
                </Button>
                <Button type="button" className="min-h-11 cursor-pointer" variant={mode === "request_changes" ? "default" : "outline"} onClick={() => setMode("request_changes")}>
                  {t("requestChanges")}
                </Button>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="buyer-name">{t("yourName")}</Label>
                <Input id="buyer-name" name="name" required maxLength={120} className="min-h-11" />
              </div>
              {mode === "request_changes" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="buyer-message">{t("message")}</Label>
                  <Textarea id="buyer-message" name="message" required maxLength={2000} />
                </div>
              ) : null}
              <Button type="submit" className="min-h-11 cursor-pointer">
                {mode === "accept" ? t("submitAccept") : t("submitRequest")}
              </Button>
            </fieldset>
          </form>
        ) : null}

        {quote.seller.footer ? <footer className="mt-10 whitespace-pre-wrap text-xs text-zinc-600">{quote.seller.footer}</footer> : null}
      </div>
    </main>
  );
}

export function PublicQuoteUnavailable({ reason }: { reason: "unavailable" | "rate_limited" }) {
  const t = useTranslations("publicQuote");
  return (
    <main className="mx-auto min-h-screen max-w-lg px-4 py-16">
      <h1 className="text-xl font-semibold">{t("title")}</h1>
      <p className="mt-3 text-sm text-zinc-600">{reason === "rate_limited" ? t("rateLimited") : t("unavailable")}</p>
    </main>
  );
}
