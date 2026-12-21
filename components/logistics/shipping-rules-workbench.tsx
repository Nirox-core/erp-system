"use client";

import { Plus } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo } from "react";

import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { CourierConnectionDto, ShippingRuleDto } from "@/lib/logistics/dto";

import { ShippingRuleDrawer } from "./shipping-rule-drawer";

export function ShippingRulesWorkbench({
  rules,
  connections,
  canMutate,
}: {
  rules: ShippingRuleDto[];
  connections: CourierConnectionDto[];
  canMutate: boolean;
}) {
  const t = useTranslations("logistics");
  const router = useRouter();
  const searchParams = useSearchParams();
  const ruleId = searchParams.get("ruleId");
  const create = searchParams.get("new") === "1";

  const byId = useMemo(() => new Map(rules.map((r) => [r.id, r])), [rules]);
  const openRule = ruleId ? (byId.get(ruleId) ?? null) : create ? null : null;

  function openDrawer(id: string | "new") {
    const next = new URLSearchParams(searchParams.toString());
    if (id === "new") {
      next.set("new", "1");
      next.delete("ruleId");
    } else {
      next.set("ruleId", id);
      next.delete("new");
    }
    router.push(`/logistics/rules?${next.toString()}`);
  }

  function closeDrawer() {
    const next = new URLSearchParams(searchParams.toString());
    next.delete("ruleId");
    next.delete("new");
    router.push(`/logistics/rules?${next.toString()}`);
  }

  function summarize(conditions: ShippingRuleDto["conditions"]): string {
    const parts: string[] = [];
    if (conditions.channels?.length) parts.push(conditions.channels.join(", "));
    if (conditions.paymentTypes?.length) {
      const names = { prepaid: t("paymentPrepaid"), cod: t("paymentCod"), credit: t("paymentCredit") };
      parts.push(conditions.paymentTypes.map((p) => names[p]).join(", "));
    }
    if (conditions.isB2b !== undefined) parts.push(conditions.isB2b ? "B2B" : "B2C");
    if (conditions.minWeightKg || conditions.maxWeightKg) {
      parts.push(`${conditions.minWeightKg ?? "0"}–${conditions.maxWeightKg ?? "∞"} kg`);
    }
    if (conditions.minOrderValue || conditions.maxOrderValue) parts.push(t("ruleValueBand"));
    if (conditions.countries?.length) parts.push(conditions.countries.join(", "));
    return parts.length ? parts.join(" · ") : t("ruleCatchAll");
  }

  const connLabel = (id: string) => {
    const c = connections.find((x) => x.id === id);
    return c ? `${c.providerName} · ${c.profile}` : id.slice(0, 8);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-base font-semibold">{t("rulesTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("rulesSubtitle")}</p>
        </div>
        {canMutate ? (
          <Button type="button" className="min-h-11" onClick={() => openDrawer("new")}>
            <Plus className="size-4" />
            {t("addRule")}
          </Button>
        ) : null}
      </div>
      <RulesTable
        rules={rules}
        summarize={summarize}
        connLabel={connLabel}
        onOpen={openDrawer}
        t={t}
      />
      <ShippingRuleDrawer
        key={ruleId ?? (create ? "new" : "closed")}
        open={!!openRule || create}
        rule={openRule}
        connections={connections}
        canMutate={canMutate}
        onClose={closeDrawer}
      />
    </div>
  );
}

function RulesTable({
  rules,
  summarize,
  connLabel,
  onOpen,
  t,
}: {
  rules: ShippingRuleDto[];
  summarize: (c: ShippingRuleDto["conditions"]) => string;
  connLabel: (id: string) => string;
  onOpen: (id: string) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="tabular-nums">{t("rulePriority")}</TableHead>
            <TableHead>{t("ruleName")}</TableHead>
            <TableHead>{t("ruleConditions")}</TableHead>
            <TableHead>{t("ruleCourier")}</TableHead>
            <TableHead>{t("ruleActive")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rules.length === 0 ? (
            <TableRow>
              <TableCell colSpan={5} className="text-muted-foreground">
                —
              </TableCell>
            </TableRow>
          ) : (
            rules.map((r) => (
              <TableRow key={r.id} className="cursor-pointer" onClick={() => onOpen(r.id)}>
                <TableCell className="font-mono tabular-nums">{r.priority}</TableCell>
                <TableCell>
                  <button type="button" className="min-h-11 text-left underline-offset-4 hover:underline">{r.name}</button>
                </TableCell>
                <TableCell className="max-w-xs truncate text-sm text-muted-foreground">{summarize(r.conditions)}</TableCell>
                <TableCell className="text-sm">{connLabel(r.courierConnectionId)}</TableCell>
                <TableCell>{r.isActive ? "✓" : "—"}</TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}