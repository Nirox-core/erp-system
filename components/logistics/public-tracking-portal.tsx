"use client";

import Image from "next/image";
import { useLocale, useTranslations } from "next-intl";

import { accentStyle } from "@/lib/color";
import { formatDateTime } from "@/lib/format";
import type { PublicTrackingDto } from "@/lib/logistics/tracking-dto";
import { PUBLIC_STATUSES } from "@/lib/logistics/tracking-dto";

const MILESTONES: (typeof PUBLIC_STATUSES)[number][] = [
  "created",
  "pickup_scheduled",
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
];

export function PublicTrackingPortal({
  tracking,
  timeZone,
}: {
  tracking: PublicTrackingDto;
  timeZone: string;
}) {
  const t = useTranslations("publicTracking");
  const locale = useLocale();
  const accent = accentStyle(tracking.seller.accentColor);
  const activeIndex = MILESTONES.findIndex((s) => s === tracking.status);

  return (
    <main className="mx-auto min-h-screen max-w-lg bg-zinc-50 px-4 py-10 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50" style={accent}>
      <header className="flex items-center gap-3">
        {tracking.seller.logoUrl ? (
          <Image src={tracking.seller.logoUrl} alt="" width={48} height={48} className="rounded-md object-contain" unoptimized />
        ) : null}
        <div>
          <p className="text-sm font-medium">{tracking.seller.name}</p>
          {tracking.sandbox ? <p className="text-xs text-muted-foreground">{t("sandbox")}</p> : null}
        </div>
      </header>
      <h1 className="mt-6 text-xl font-semibold tracking-tight">{t("title")}</h1>
      <p role="status" className="mt-2 inline-block rounded-md border px-3 py-1 text-sm font-medium">{eventLabel(t, tracking.status)}</p>
      <dl className="mt-4 space-y-2 text-sm">
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">{t("carrier")}</dt>
          <dd>{tracking.carrier ?? "—"}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">{t("awb")}</dt>
          <dd className="font-mono tabular-nums">{tracking.awb}</dd>
        </div>
        {tracking.estimatedDeliveryAt ? (
          <div className="flex justify-between gap-2">
            <dt className="text-muted-foreground">{t("edd")}</dt>
            <dd className="tabular-nums">{formatDateTime(tracking.estimatedDeliveryAt, locale, timeZone)}</dd>
          </div>
        ) : null}
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">{t("destination")}</dt>
          <dd>
            {[tracking.destination.city, tracking.destination.region, tracking.destination.country].filter(Boolean).join(", ")}
          </dd>
        </div>
      </dl>
      <section className="mt-8" aria-label={t("timeline")}>
        <ol className="flex justify-between gap-1 text-xs">
          {MILESTONES.map((m, i) => (
            <li key={m} className="flex-1 text-center" aria-current={i === activeIndex ? "step" : undefined}>
              <MilestoneDot filled={i <= activeIndex} />
              <span className="mt-1 block">{t(`milestone_${m}`)}</span>
            </li>
          ))}
        </ol>
      </section>
      <section className="mt-8">
        <h2 className="text-sm font-medium">{t("timeline")}</h2>
        <ol className="mt-3 space-y-2 border-l pl-4 text-sm">
          {tracking.events.map((e, i) => (
            <li key={`${e.at}-${i}`}>
              <p className="font-medium">{eventLabel(t, e.status)}</p>
              <p className="text-xs text-muted-foreground tabular-nums">
                <time dateTime={e.at}>{formatDateTime(e.at, locale, timeZone)}</time>
                {e.location ? ` · ${e.location}` : ""}
              </p>
            </li>
          ))}
        </ol>
      </section>
      {(tracking.seller.supportEmail || tracking.seller.supportPhone) && (
        <p className="mt-8 text-sm text-muted-foreground">
          {t("support")}{" "}
          {[tracking.seller.supportEmail, tracking.seller.supportPhone].filter(Boolean).join(" · ")}
        </p>
      )}
    </main>
  );
}

function eventLabel(t: ReturnType<typeof useTranslations>, status: (typeof PUBLIC_STATUSES)[number]) {
  const key = `milestone_${status}` as const;
  try {
    return t(key);
  } catch {
    return status;
  }
}

function MilestoneDot({ filled }: { filled: boolean }) {
  return <span className={`mx-auto block h-2 w-2 rounded-full ${filled ? "bg-[hsl(var(--tenant-accent))]" : "bg-zinc-300"}`} />;
}

export function PublicTrackingUnavailable() {
  const t = useTranslations("publicTracking");
  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center px-4 py-10 text-center">
      <h1 className="text-xl font-semibold">{t("unavailable")}</h1>
      <p className="mt-3 text-sm text-muted-foreground">{t("unavailableBody")}</p>
    </main>
  );
}