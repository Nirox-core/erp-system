"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { can, type Permission } from "@/lib/auth/rbac";
import type { MembershipRole } from "@/types";

type GuideId =
  | "businessProfile"
  | "products"
  | "virtualCombos"
  | "csvImport"
  | "stock"
  | "integrations"
  | "ordersPos"
  | "crmQuotes"
  | "logistics"
  | "realtimeAlerts"
  | "procurementReconciliation"
  | "aiCopilot";

type GuideCard = {
  id: GuideId;
  permission: Permission | null;
  ctaHref?: string;
  ctaPermission?: Permission | null;
  steps: number;
};

/** next-intl keys are dynamic by guide id; values are validated in messages/en.json. */
function guideText(t: ReturnType<typeof useTranslations<"help">>, key: string): string {
  return (t as (messageKey: string) => string)(key);
}

const GUIDES: GuideCard[] = [
  { id: "businessProfile", permission: "settings.view", ctaHref: "/settings", ctaPermission: "settings.view", steps: 4 },
  { id: "products", permission: "catalog.view", ctaHref: "/catalog", ctaPermission: "catalog.view", steps: 5 },
  { id: "virtualCombos", permission: "catalog.view", ctaHref: "/catalog?section=products", ctaPermission: "catalog.view", steps: 5 },
  { id: "csvImport", permission: "catalog.manage", ctaHref: "/catalog/import/sample", ctaPermission: "catalog.manage", steps: 4 },
  { id: "stock", permission: "inventory.view", ctaHref: "/inventory", ctaPermission: "inventory.view", steps: 4 },
  { id: "integrations", permission: "channels.view", ctaHref: "/integrations", ctaPermission: "channels.view", steps: 4 },
  { id: "ordersPos", permission: "orders.view", ctaHref: "/orders", ctaPermission: "orders.view", steps: 4 },
  { id: "crmQuotes", permission: "crm.view", ctaHref: "/crm", ctaPermission: "crm.view", steps: 4 },
  { id: "logistics", permission: "logistics.view", ctaHref: "/logistics", ctaPermission: "logistics.view", steps: 4 },
  {
    id: "realtimeAlerts",
    permission: "alerts.view",
    ctaHref: "/settings/notifications",
    ctaPermission: "alerts.view",
    steps: 5,
  },
  {
    id: "procurementReconciliation",
    permission: "procurement.receive",
    ctaHref: "/procurement",
    ctaPermission: "procurement.receive",
    steps: 5,
  },
  { id: "aiCopilot", permission: "ai.copilot", ctaHref: "/ai", ctaPermission: "ai.forecast", steps: 5 },
];

export function HelpCenter({ role }: { role: MembershipRole }) {
  const t = useTranslations("help");
  const [q, setQ] = useState("");

  const visible = useMemo(() => {
    const query = q.trim().toLowerCase();
    return GUIDES.filter((g) => (g.permission ? can(role, g.permission) : true)).filter((g) => {
      if (!query) return true;
      const title = t(`guides.${g.id}.title`).toLowerCase();
      const body = t(`guides.${g.id}.body`).toLowerCase();
      const steps = Array.from({ length: g.steps }, (_, i) => guideText(t, `guides.${g.id}.step${i + 1}`))
        .join(" ")
        .toLowerCase();
      return title.includes(query) || body.includes(query) || steps.includes(query);
    });
  }, [q, role, t]);

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </header>
      <div className="space-y-1.5">
        <label htmlFor="help-search" className="text-sm font-medium">
          {t("searchLabel")}
        </label>
        <Input
          id="help-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("searchPlaceholder")}
          className="min-h-11"
          autoComplete="off"
        />
      </div>
      <ul className="grid gap-4 sm:grid-cols-2">
        {visible.map((guide) => (
          <GuideCardItem key={guide.id} guide={guide} role={role} />
        ))}
      </ul>
      {visible.length === 0 ? <p className="text-sm text-muted-foreground">{t("noResults")}</p> : null}
    </div>
  );
}

function GuideCardItem({ guide, role }: { guide: GuideCard; role: MembershipRole }) {
  const t = useTranslations("help");
  const id = guide.id;
  const showCta = guide.ctaHref && (!guide.ctaPermission || can(role, guide.ctaPermission));
  const isSample = id === "csvImport";
  return (
    <li className="flex flex-col rounded-lg border p-4 shadow-none">
      <h2 className="text-base font-semibold">{t(`guides.${id}.title`)}</h2>
      <p className="mt-1 flex-1 text-sm text-muted-foreground">{t(`guides.${id}.body`)}</p>
      <ol className="mt-3 list-decimal space-y-1 pl-4 text-sm">
        {Array.from({ length: guide.steps }, (_, i) => (
          <li key={i + 1}>{guideText(t, `guides.${id}.step${i + 1}`)}</li>
        ))}
      </ol>
      {showCta ? (
        <Button type="button" variant="outline" className="mt-4 min-h-11 w-full cursor-pointer" asChild>
          {isSample ? <a href={guide.ctaHref}>{t(`guides.${id}.cta`)}</a> : <Link href={guide.ctaHref!}>{t(`guides.${id}.cta`)}</Link>}
        </Button>
      ) : null}
    </li>
  );
}