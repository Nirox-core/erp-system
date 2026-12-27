"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";

import { loadProductMovementsAction } from "@/app/(dashboard)/inventory/read-actions";
import { ActorName } from "@/components/audit/actor-name";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { BundleComponentDTO, ProductMovementDTO } from "@/lib/catalog/dto";
import { formatDateTime, formatNumber, formatSignedNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

const BUCKET_LABEL = {
  available: "bucketAvailable",
  reserved: "bucketReserved",
  damaged: "bucketDamaged",
  in_transit: "bucketInTransit",
} as const;

type State = { key: string; rows: ProductMovementDTO[]; hasMore: boolean; error: string | null };

/**
 * Who changed this product's stock, newest first (product drawer, Inventory tab; stock roles only, checked again by the action).
 * `version` changes with the balances, so a new adjustment reloads the list. Rows belong to one product, filter and version:
 * an answer for anything else is dropped.
 */
export function ProductMovements({ productId, version, timeZone }: { productId: string; version: string; timeZone: string }) {
  const t = useTranslations("catalog");
  const tErrors = useTranslations("errors");
  const message = useActionMessage();
  const locale = useLocale();
  const headingId = useId();
  const [all, setAll] = useState(false);
  const [state, setState] = useState<State | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState<string | null>(null);

  const key = `${productId}|${all}|${version}|${attempt}`;
  const current = state?.key === key ? state : null;

  async function load(beforeSeq?: string): Promise<Omit<State, "key">> {
    try {
      const result = await loadProductMovementsAction({ productId, allMovements: all, beforeSeq });
      return result.ok ? { ...result.data, error: null } : { rows: [], hasMore: false, error: message(result) };
    } catch (err) {
      console.error("[inventory] product movements failed", err);
      return { rows: [], hasMore: false, error: tErrors("noReply") };
    }
  }

  useEffect(() => {
    let live = true;
    void load().then((page) => {
      if (live) setState({ key, ...page });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds everything the request depends on
  }, [key]);

  async function loadMore() {
    const last = current?.rows.at(-1);
    if (!last || loadingMore === key) return;
    setLoadingMore(key);
    const page = await load(last.seq);
    setLoadingMore((k) => (k === key ? null : k));
    setState((s) => {
      if (s?.key !== key || s.rows.at(-1)?.seq !== last.seq) return s;
      return page.error ? { ...s, error: page.error } : { key, rows: [...s.rows, ...page.rows], hasMore: page.hasMore, error: null };
    });
  }

  const cells = (row: ProductMovementDTO) => ({
    date: <time dateTime={row.createdAt}>{formatDateTime(row.createdAt, locale, timeZone)}</time>,
    person: <ActorName actor={row.actor} />,
    location: <span className="break-all font-mono sm:break-normal">{row.warehouseCode}</span>,
    bucket: t(BUCKET_LABEL[row.bucket]),
    change: formatSignedNumber(row.quantityDelta, locale),
    balance: formatNumber(row.balanceAfter, locale),
    reason: (
      <>
        {all ? <span className="block font-medium">{t(`movement.${row.movementType}`)}</span> : null}
        {row.reason ?? (all ? null : "—")}
      </>
    ),
  });

  return (
    <section aria-labelledby={headingId} aria-busy={!current} className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h3 id={headingId} className="text-sm font-medium">{all ? t("movementsTitle") : t("adjustmentsTitle")}</h3>
        <button
          type="button"
          role="switch"
          aria-checked={all}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setAll((on) => !on)}
        >
          <span aria-hidden="true" className={cn("inline-flex h-5 w-9 items-center rounded-full border p-0.5", all ? "justify-end border-primary bg-primary" : "justify-start border-input bg-muted")}>
            <span className={cn("size-3.5 rounded-full", all ? "bg-primary-foreground" : "bg-muted-foreground")} />
          </span>
          {t("allMovements")}
        </button>
      </div>
      {!current ? <Skeleton className="h-24 w-full" /> : null}
      {current?.error && current.rows.length === 0 ? (
        <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
          <span>{current.error}</span>
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setAttempt((n) => n + 1)}>
            {t("tryAgain")}
          </Button>
        </Alert>
      ) : null}
      {current && !current.error && current.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{all ? t("noMovements") : t("noAdjustments")}</p>
      ) : null}
      {current && current.rows.length > 0 ? (
        <>
          <div className="hidden rounded-md border sm:block">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th scope="col" className="p-2 font-medium">{t("movDate")}</th>
                  <th scope="col" className="p-2 font-medium">{t("movPerson")}</th>
                  <th scope="col" className="p-2 font-medium">{t("movLocation")}</th>
                  <th scope="col" className="p-2 font-medium">{t("bucket")}</th>
                  <th scope="col" className="p-2 text-right font-medium">{t("movChange")}</th>
                  <th scope="col" className="p-2 text-right font-medium">{t("movBalance")}</th>
                  <th scope="col" className="p-2 font-medium">{t("reason")}</th>
                </tr>
              </thead>
              <tbody>
                {current.rows.map((row) => {
                  const c = cells(row);
                  return (
                    <tr key={row.seq} className="border-b align-top last:border-b-0">
                      <td className="p-2 tabular-nums">{c.date}</td>
                      <td className="p-2">{c.person}</td>
                      <td className="p-2 tabular-nums">{c.location}</td>
                      <td className="p-2">{c.bucket}</td>
                      <td className="whitespace-nowrap p-2 text-right font-medium tabular-nums">{c.change}</td>
                      <td className="whitespace-nowrap p-2 text-right tabular-nums">{c.balance}</td>
                      <td className="p-2 [overflow-wrap:anywhere]">{c.reason}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* Seven columns do not fit on a phone. */}
          <ul className="divide-y rounded-md border sm:hidden">
            {current.rows.map((row) => {
              const c = cells(row);
              return (
                <li key={row.seq} className="space-y-2 p-3 text-xs">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{c.person}</p>
                      <p className="tabular-nums text-muted-foreground">{c.date}</p>
                    </div>
                    <p className="shrink-0 text-sm font-medium tabular-nums">
                      <span className="sr-only">{t("movChange")} </span>
                      {c.change}
                    </p>
                  </div>
                  <dl className="grid grid-cols-3 gap-2">
                    {([["movLocation", c.location], ["bucket", c.bucket], ["movBalance", c.balance]] as const).map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="text-muted-foreground">{t(label)}</dt>
                        <dd className="tabular-nums">{value}</dd>
                      </div>
                    ))}
                    <div className="col-span-3 min-w-0">
                      <dt className="text-muted-foreground">{t("reason")}</dt>
                      <dd className="[overflow-wrap:anywhere]">{c.reason}</dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
          {current.error ? <Alert variant="destructive">{current.error}</Alert> : null}
          {current.hasMore ? (
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={loadingMore === key} onClick={() => void loadMore()}>
              {loadingMore === key ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
              {t("loadMore")}
            </Button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** A combo holds no stock, so it has no movements: its items do. */
export function ComboMovementsNote({ items }: { items: BundleComponentDTO[] }) {
  const t = useTranslations("catalog");
  const headingId = useId();
  const searchParams = useSearchParams();
  const href = (productId: string) => {
    const next = new URLSearchParams(searchParams.toString());
    for (const name of ["new", "created", "variantOf"]) next.delete(name);
    next.set("productId", productId);
    next.set("tab", "inventory");
    return `/catalog?${next.toString()}`;
  };
  return (
    <section aria-labelledby={headingId} className="space-y-2 border-t pt-3">
      <h3 id={headingId} className="text-sm font-medium">{t("adjustmentsTitle")}</h3>
      <p className="text-sm text-muted-foreground">{t("comboNoMovements")}</p>
      <ul className="divide-y rounded-md border">
        {items.map((item) => (
          <li key={item.componentProductId}>
            <Link href={href(item.componentProductId)} className="flex min-h-11 flex-wrap items-center gap-x-2 px-3 py-2 text-sm underline-offset-2 hover:underline">
              <span className="break-all font-mono font-medium tabular-nums">{item.sku}</span>
              <span className="min-w-0 break-words text-muted-foreground">{item.name}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
